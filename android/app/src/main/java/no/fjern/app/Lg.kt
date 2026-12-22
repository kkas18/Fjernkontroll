package no.fjern.app

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/**
 * LG webOS via SSAP over WebSocket. Nyere firmware krever wss:// på port 3001 med et selvsignert
 * sertifikat; eldre modeller bruker ws:// på port 3000. Sertifikatet låses ved første paring
 * (trust on first use), og en låst TV faller aldri tilbake til ukryptert ws://.
 *
 * All tilstand endres på én tråd (som JavaScript-hendelsesløkken i Node-versjonen).
 */
class LgSession(
    private val keyStore: KeyStore,
    private val scope: CoroutineScope,
    private val log: (String) -> Unit = {},
    private val connectTimeoutMs: Long = 5000,
    private val pairingTimeoutMs: Long = 30_000,
    private val requestTimeoutMs: Long = 4000,
    private val reconnectDelays: List<Long> = RECONNECT_DELAYS,
    private val heartbeatMs: Long = HEARTBEAT_MS,
    private val heartbeatTimeoutMs: Long = 5000,
    private val wakeDelays: List<Long> = listOf(3000, 3000, 4000, 5000, 5000, 5000, 5000),
) {
    companion object {
        const val IDLE = "Frakoblet"
        const val CONNECTING = "Kobler til LG TV …"
        const val RECONNECTING = "Forbindelsen falt ut. Kobler til igjen …"
        const val WAKING = "Slår på TV-en …"
        const val PAIRING = "Godkjenn paringen på TV-skjermen."
        const val PREPARING = "Paring godkjent. Klargjør navigasjon …"
        const val READY = "Tilkoblet"
        const val UNREACHABLE = "Fikk ikke kontakt med LG TV. Sjekk at den er på og at IP-adressen stemmer."
        const val PAIRING_TIMEOUT = "Paringen ble ikke godkjent i tide. Velg TV-en og prøv igjen."
        const val REJECTED = "TV-en avviste paringen. Velg TV-en og prøv igjen."
        const val NO_POINTER = "TV-en ga ikke tilgang til navigasjon. Trykk «Par på nytt» og godkjenn forespørselen på TV-en."
        const val POINTER_LOST = "Navigasjonen ble frakoblet. Velg TV-en for å koble til igjen."
        const val POINTER_FAILED = "Fikk ikke kontakt med navigasjonen på TV-en. Prøv igjen om litt."
        const val LOST = "LG TV ble frakoblet. Velg TV-en for å koble til igjen."
        const val CERT_CHANGED = "TV-ens sertifikat er endret siden paringen. Det kan bety at noen utgir seg for TV-en. Par på nytt bare hvis TV-en er tilbakestilt eller oppdatert."
        const val NO_WAKE = "Slå på krever at TV-en har vært tilkoblet én gang, og at «Slå på via Wi‑Fi» er aktivert i TV-ens innstillinger."

        /**
         * Gjenoppkobling når en klar forbindelse faller ut: raskt først, deretter hvert 30. sekund i ca.
         * 4,5 minutter (TV-en kan være i ferd med å starte, eller telefonen bytter Wi‑Fi-punkt).
         */
        val RECONNECT_DELAYS: List<Long> = listOf(1000L, 2000L, 4000L, 8000L, 15_000L) + List(8) { 30_000L }

        /**
         * Livstegn: har TV-en vært stille så lenge mens appen er åpen, spør vi om lydstatus. To svar som
         * uteblir betyr at forbindelsen er død (TV-en i hvilemodus, nytt Wi‑Fi-punkt), og da kobler vi til på nytt.
         */
        const val HEARTBEAT_MS = 15_000L

        /**
         * Hvilken kilde TV-en viser. En HDMI- eller annen ekstern inngang er en egen «app» på webOS
         * (com.webos.app.hdmi2 osv.). Inngangslisten gir appId per inngang, med navnet brukeren har gitt
         * den (for eksempel «Allente»). Apper og TV-kanaler gir null. Samme regler som lib/lg.mjs.
         */
        val INPUT_APP = Regex("^com\\.webos\\.app\\.(hdmi\\d+|externalinput\\.[\\w.]+|av\\d*|component\\d*)$", RegexOption.IGNORE_CASE)
        const val SOURCE_MS = 4000L

        fun describeSource(appId: String?, inputs: List<InputApp>): Source? {
            if (appId == null || !INPUT_APP.matches(appId)) return null
            inputs.firstOrNull { it.appId == appId }?.let { return Source(it.id, it.name) }
            val hdmi = Regex("hdmi(\\d+)$", RegexOption.IGNORE_CASE).find(appId)
            return Source(appId, if (hdmi != null) "HDMI ${hdmi.groupValues[1]}" else "Ekstern kilde")
        }
        const val POINTER_URI = "ssap://com.webos.service.networkinput/getPointerInputSocket"

        /**
         * Pekersocketen (navigasjon): TV-en oppgir ofte ws://…:3000 selv når kontrollforbindelsen er
         * kryptert, men nyere webOS har stengt port 3000. Da prøves wss://…:3001 først.
         */
        fun pointerUrls(socketPath: String, secure: Boolean): List<String> {
            val match = Regex("^ws://([^/]+):3000(/.*)?$").find(socketPath)
            if (secure && match != null) {
                val rest = match.groupValues[2].ifEmpty { "/" }
                return listOf("wss://${match.groupValues[1]}:3001$rest", socketPath)
            }
            return listOf(socketPath)
        }

        // Samme tillatelser som LG-biblioteket i Home Assistant (aiowebostv). CONTROL_MOUSE_AND_KEYBOARD
        // er påkrevd for pekersocketen (navigasjon); uten den svarer TV-en «401 insufficient permissions».
        val PERMISSIONS = listOf(
            "APP_TO_APP", "CLOSE", "CONTROL_AUDIO", "CONTROL_DISPLAY", "CONTROL_INPUT_JOYSTICK",
            "CONTROL_INPUT_MEDIA_PLAYBACK", "CONTROL_INPUT_MEDIA_RECORDING", "CONTROL_INPUT_TEXT", "CONTROL_INPUT_TV",
            "CONTROL_MOUSE_AND_KEYBOARD", "CONTROL_POWER", "CONTROL_TV_SCREEN", "LAUNCH", "LAUNCH_WEBAPP",
            "READ_APP_STATUS", "READ_COUNTRY_INFO", "READ_CURRENT_CHANNEL", "READ_INPUT_DEVICE_LIST",
            "READ_INSTALLED_APPS", "READ_LGE_SDX", "READ_LGE_TV_INPUT_EVENTS", "READ_NETWORK_STATE",
            "READ_NOTIFICATIONS", "READ_POWER_STATE", "READ_RUNNING_APPS", "READ_SETTINGS", "READ_TV_CHANNEL_LIST",
            "READ_TV_CURRENT_TIME", "READ_UPDATE_INFO", "SEARCH", "TEST_OPEN", "TEST_PROTECTED", "TEST_SECURE",
            "UPDATE_FROM_REMOTE_APP", "WRITE_NOTIFICATION_ALERT", "WRITE_NOTIFICATION_TOAST", "WRITE_SETTINGS",
        )

        /** Økes når tillatelsene endres; eldre nøkler gir ikke de nye tillatelsene, så da parer vi på nytt. */
        const val MANIFEST_REVISION = 2

        fun registrationPayload(stored: KeyStore.Entry?): JSONObject {
            val manifest = JSONObject()
                .put("manifestVersion", 1)
                .put("appVersion", "1.1")
                .put("permissions", JSONArray(PERMISSIONS))
            val payload = JSONObject().put("forcePairing", false).put("pairingType", "PROMPT").put("manifest", manifest)
            if (stored?.key != null && stored.rev == MANIFEST_REVISION) payload.put("client-key", stored.key)
            return payload
        }
        // Knappenavn for pekersocketen (samme liste som LG-fjernkontrollen; se homebridge-webos-tv).
        val BUTTONS = mapOf(
            "Up" to "UP", "Down" to "DOWN", "Left" to "LEFT", "Right" to "RIGHT", "Select" to "ENTER", "Back" to "BACK", "Home" to "HOME",
            "Red" to "RED", "Green" to "GREEN", "Yellow" to "YELLOW", "Blue" to "BLUE",
            "Info" to "INFO", "Guide" to "PROGRAM", "List" to "LIST", "Dash" to "DASH", "Exit" to "EXIT", "Settings" to "MENU",
            "Subtitles" to "CC", "Teletext" to "TELETEXT", "Aspect" to "ASPECT_RATIO", "Recent" to "RECENT",
        ) + (0..9).associate { "Num$it" to "$it" }
        val EXTRA_KEYS = (0..9).map { "Num$it" } + listOf(
            "Red", "Green", "Yellow", "Blue", "Info", "Guide", "List", "Dash", "Exit", "Settings",
            "Subtitles", "Teletext", "Aspect", "Recent", "Enter",
        )
        const val YOUTUBE_APP_ID = "youtube.leanback.v4"
        val REQUESTS: Map<String, Pair<String, JSONObject?>> = mapOf(
            "VolumeUp" to ("ssap://audio/volumeUp" to null),
            "VolumeDown" to ("ssap://audio/volumeDown" to null),
            "PowerOff" to ("ssap://system/turnOff" to null),
            "Play" to ("ssap://media.controls/play" to null),
            "Pause" to ("ssap://media.controls/pause" to null),
            "Rewind" to ("ssap://media.controls/rewind" to null),
            "FastForward" to ("ssap://media.controls/fastForward" to null),
            "ChannelUp" to ("ssap://tv/channelUp" to null),
            "ChannelDown" to ("ssap://tv/channelDown" to null),
            "Backspace" to ("ssap://com.webos.service.ime/deleteCharacters" to JSONObject().put("count", 1)),
            "Enter" to ("ssap://com.webos.service.ime/sendEnterKey" to null),
        )

        fun fingerprint(cert: X509Certificate): String =
            MessageDigest.getInstance("SHA-256").digest(cert.encoded).joinToString(":") { "%02X".format(it) }
    }

    /** Kilden TV-en viser (en inngang), slik den sendes til grensesnittet. */
    data class Source(val id: String, val name: String) {
        fun toJson(): JSONObject = JSONObject().put("id", id).put("name", name)
    }

    /** En inngang med appId-en webOS bruker når inngangen vises. */
    data class InputApp(val appId: String, val id: String, val name: String)

    private class CertificateMismatch : Exception("Sertifikatet til TV-en er endret")

    /** En åpen WebSocket med tilhørende sertifikatavtrykk (for wss). */
    private class Socket(val ws: WebSocket, val fingerprint: String?) {
        @Volatile var open = true
    }

    private val state = Dispatchers.IO.limitedParallelism(1)
    private val baseClient = OkHttpClient.Builder()
        .connectTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    @Volatile var host: String? = null; private set
    @Volatile var ready = false; private set
    @Volatile var status: String = IDLE; private set
    @Volatile var code: String? = null; private set
    @Volatile var canWake = false; private set
    @Volatile var model: String? = null; private set
    @Volatile var source: Source? = null; private set
    private var sourceAt = 0L
    private var sourceBusy = false
    private var sourceUnsupported = false
    private var inputApps: List<InputApp> = emptyList()
    private var lastPlay = false

    private var generation = 0
    private var control: Socket? = null
    private var pointer: Socket? = null
    private var pointerOpening: Deferred<Unit>? = null
    private var secure = false
    private var lastHeard = 0L
    private var misses = 0
    private var probing = false
    private var apps: List<App> = emptyList()
    private var pairingJob: Job? = null
    private var reconnectJob: Job? = null
    private val pending = ConcurrentHashMap<String, CompletableDeferred<JSONObject?>>()
    private val sequence = AtomicInteger()

    private fun current(gen: Int) = gen == generation

    private fun clientFor(expected: String?, captured: AtomicReference<String?>): OkHttpClient {
        // Selvsignerte TV-sertifikater kan ikke verifiseres mot en CA. I stedet låses avtrykket.
        val trust = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
            override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String?) {
                val fp = fingerprint(chain[0])
                captured.set(fp)
                if (expected != null && fp != expected) throw CertificateException("mismatch")
            }
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        val context = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), SecureRandom()) }
        return baseClient.newBuilder()
            .sslSocketFactory(context.socketFactory, trust)
            .hostnameVerifier { _, _ -> true }
            .build()
    }

    private suspend fun openSocket(url: String, expected: String?, onMessage: (Socket, String) -> Unit, onClose: (Socket) -> Unit): Socket {
        val captured = AtomicReference<String?>(null)
        val opened = CompletableDeferred<Socket>()
        var socketRef: Socket? = null
        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val socket = Socket(webSocket, captured.get())
                socketRef = socket
                opened.complete(socket)
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                socketRef?.let { socket -> scope.launch(state) { onMessage(socket, text) } }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = closed()
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (!opened.isCompleted) {
                    val mismatch = expected != null && captured.get() != null && captured.get() != expected
                    opened.completeExceptionally(if (mismatch) CertificateMismatch() else t)
                } else {
                    closed()
                }
            }
            private fun closed() {
                val socket = socketRef ?: return
                if (!socket.open) return
                socket.open = false
                scope.launch(state) { onClose(socket) }
            }
        }
        val client = if (url.startsWith("wss:")) clientFor(expected, captured) else baseClient
        val ws = client.newWebSocket(Request.Builder().url(url).build(), listener)
        return try {
            withTimeout(connectTimeoutMs + 1000) { opened.await() }
        } catch (e: TimeoutCancellationException) {
            ws.cancel()
            throw e
        }
    }

    private fun closeSocket(socket: Socket?) {
        socket ?: return
        socket.open = false
        runCatching { socket.ws.close(1000, null) }
    }

    private fun rejectPending(reason: String) {
        for (deferred in pending.values) deferred.completeExceptionally(UserError(reason, 502))
        pending.clear()
    }

    private fun resetLocked() {
        generation += 1
        pairingJob?.cancel()
        reconnectJob?.cancel()
        rejectPending(LOST)
        closeSocket(pointer)
        closeSocket(control)
        host = null; control = null; pointer = null; ready = false; status = IDLE; code = null; canWake = false; apps = emptyList(); model = null
        pointerOpening = null; secure = false; lastHeard = 0L; misses = 0; probing = false
        source = null; sourceAt = 0L; sourceBusy = false; sourceUnsupported = false; inputApps = emptyList()
    }

    /**
     * Kontrollforbindelsen falt ut (eller svarer ikke): avvis ventende kall, og koble til på nytt med
     * lagret nøkkel hvis TV-en var klar.
     */
    private fun controlLost(gen: Int, s: Socket, target: String) {
        if (!current(gen) || control !== s) return
        val wasReady = ready || pointer != null
        pairingJob?.cancel()
        rejectPending(LOST)
        ready = false
        control = null
        closeSocket(pointer)
        pointer = null
        if (wasReady) scheduleReconnect(target, 0, reconnectDelays)
        else if (status != PAIRING_TIMEOUT) status = LOST
    }

    /** Halvåpen forbindelse (etter hvilemodus eller Wi‑Fi-bytte): kutt den, og koble til på nytt. */
    private fun dropControl(reason: String) {
        val socket = control ?: return
        val target = host ?: return
        log("LG: $reason, kobler til på nytt")
        socket.open = false
        runCatching { socket.ws.cancel() }
        controlLost(generation, socket, target)
    }

    /** Et svar som uteblir, telles. To på rad (uten noe annet fra TV-en imellom) betyr død forbindelse. */
    private fun missed() {
        misses += 1
        if (misses >= 2 && ready) dropControl("TV-en svarer ikke")
    }

    suspend fun disconnect() = withContext(state) { resetLocked() }

    private fun scheduleReconnect(target: String, attempt: Int, delays: List<Long>, message: String = RECONNECTING) {
        if (attempt >= delays.size) {
            status = UNREACHABLE
            return
        }
        val gen = generation
        status = message
        reconnectJob?.cancel()
        reconnectJob = scope.launch(state) {
            delay(delays[attempt])
            if (!current(gen)) return@launch
            // connectLocked() avbryter reconnectJob; nullstill først, ellers avbryter jobben seg selv
            // og forbindelsen blir stående på «Kobler til igjen …».
            reconnectJob = null
            connectLocked(target, Auto(attempt, delays, message))
        }
    }

    private data class Auto(val attempt: Int, val delays: List<Long>, val message: String)

    private suspend fun request(uri: String, payload: JSONObject? = null, timeoutMs: Long = requestTimeoutMs): JSONObject? {
        val socket = control
        if (socket == null || !socket.open) throw UserError(status, 409)
        val id = "req_${sequence.incrementAndGet()}"
        val deferred = CompletableDeferred<JSONObject?>()
        pending[id] = deferred
        val message = JSONObject().put("type", "request").put("id", id).put("uri", uri)
        if (payload != null) message.put("payload", payload)
        socket.ws.send(message.toString())
        return try {
            withTimeout(timeoutMs) { deferred.await() }
        } catch (e: TimeoutCancellationException) {
            pending.remove(id)
            missed()
            throw UserError("LG TV svarte ikke på kommandoen.", 504)
        }
    }

    private suspend fun openControl(target: String, pinned: String?, onMessage: (Socket, String) -> Unit, onClose: (Socket) -> Unit): Pair<Socket, Boolean> {
        val attempts = buildList {
            add("wss://$target:3001/")
            // En TV med låst sertifikat skal aldri nedgraderes til ukryptert forbindelse.
            if (pinned == null) add("ws://$target:3000/")
        }
        var last: Throwable? = null
        for (url in attempts) {
            try {
                val socket = openSocket(url, if (url.startsWith("wss:")) pinned else null, onMessage, onClose)
                log("LG: tilkoblet $url")
                return socket to url.startsWith("wss:")
            } catch (e: CertificateMismatch) {
                throw e
            } catch (e: Throwable) {
                e.rethrowCancellation()
                last = e
                log("LG: $url feilet (${e.message})")
            }
        }
        throw last ?: IllegalStateException("Ingen forbindelse")
    }

    private suspend fun rememberMac(target: String) {
        try {
            val info = request("ssap://com.webos.service.connectionmanager/getinfo")
            val mac = Wol.normalizeMac(info?.optJSONObject("wifiInfo")?.optString("macAddress"))
                ?: Wol.normalizeMac(info?.optJSONObject("wiredInfo")?.optString("macAddress"))
            if (mac != null) {
                canWake = true
                keyStore.update(target, mac = mac)
            }
        } catch (e: Exception) {
            e.rethrowCancellation()
            log("LG: fant ikke MAC-adresse (${e.message})")
        }
    }

    /** TV-en ga ikke tilgang til navigasjon (manglende tillatelse): det krever ny paring. */
    private fun denyPointer() {
        ready = false
        status = NO_POINTER
        code = "needs-repair"
    }

    /**
     * Henter adressen til pekersocketen og åpner den. TV-en lukker den av og til selv; da åpnes en ny
     * (i bakgrunnen og ved neste knappetrykk) uten at resten av forbindelsen påvirkes.
     */
    private suspend fun openPointer(gen: Int) {
        val path = try {
            request(POINTER_URI)?.optString("socketPath")
        } catch (e: Exception) {
            e.rethrowCancellation()
            if (!current(gen)) return
            log("LG: pekersocket avvist (${e.message})")
            // Bare et eksplisitt nei fra TV-en (502) over en levende forbindelse betyr manglende tillatelse. Et
            // tidsavbrudd, eller en forbindelse som falt ut imens, skal gi ny tilkobling, ikke «Par på nytt».
            if (e is UserError && e.status == 502 && control?.open == true) denyPointer()
            return
        }
        if (!current(gen)) return
        if (path.isNullOrEmpty() || !Regex("^wss?://").containsMatchIn(path)) return denyPointer()
        for (url in pointerUrls(path, secure)) {
            try {
                val socket = openSocket(url, null, { _, _ -> }) { closed -> pointerClosed(gen, closed) }
                if (!current(gen) || control?.open != true) return closeSocket(socket)
                pointer = socket
                log("LG: navigasjon tilkoblet (${if (url.startsWith("wss:")) "kryptert" else "ukryptert"})")
                return
            } catch (e: Exception) {
                e.rethrowCancellation()
                log("LG: pekersocket $url feilet (${e.message})")
            }
        }
    }

    private fun pointerClosed(gen: Int, closed: Socket) {
        if (!current(gen) || pointer !== closed) return
        pointer = null
        log("LG: TV-en lukket navigasjonen, åpner en ny")
        scope.launch(state) {
            delay(500)
            if (current(gen) && ready && pointer == null) {
                try { ensurePointer() } catch (e: Exception) { e.rethrowCancellation() }
            }
        }
    }

    /** Gir en åpen pekersocket, og åpner en ny hvis TV-en har lukket den. Samtidige kall deler forsøket. */
    private suspend fun ensurePointer(): Socket {
        pointer?.takeIf { it.open }?.let { return it }
        val gen = generation
        val opening = pointerOpening?.takeIf { it.isActive } ?: scope.async(state) { openPointer(gen) }.also { pointerOpening = it }
        opening.await()
        if (current(gen)) pointer?.takeIf { it.open }?.let { return it }
        throw UserError(if (ready) POINTER_FAILED else status, 502)
    }

    /**
     * Kalles ved hver statusforespørsel fra appen (hvert 2,5 s mens den er åpen). Har TV-en vært stille
     * lenge, spør vi om lydstatus; svar som uteblir, telles i request(). I bakgrunnen sendes ingenting.
     */
    /**
     * Hvilken kilde TV-en viser, hentet høyst hvert 4. sekund og bare når appen spør etter status (den er
     * åpen). Navnet på inngangen hentes første gang en ukjent inngang vises. Sier TV-en nei (manglende
     * tillatelse eller eldre webOS), spør vi ikke igjen i denne økten.
     */
    fun refreshSource() {
        scope.launch(state) {
            val now = System.currentTimeMillis()
            if (!ready || sourceBusy || sourceUnsupported || now - sourceAt < SOURCE_MS) return@launch
            sourceBusy = true
            sourceAt = now
            val gen = generation
            try {
                val appId = request("ssap://com.webos.applicationManager/getForegroundAppInfo")?.optString("appId")?.ifEmpty { null }
                if (appId != null && INPUT_APP.matches(appId) && inputApps.none { it.appId == appId }) {
                    try { loadInputs() } catch (e: Exception) { e.rethrowCancellation() }
                }
                if (current(gen)) source = describeSource(appId, inputApps)
            } catch (e: Exception) {
                e.rethrowCancellation()
                if (current(gen) && e is UserError && e.status == 502 && control?.open == true) {
                    sourceUnsupported = true
                    log("LG: TV-en oppgir ikke kilde (${e.message})")
                }
            } finally {
                if (current(gen)) sourceBusy = false
            }
        }
    }

    fun keepAlive() {
        scope.launch(state) {
            val socket = control
            if (!ready || probing || socket == null || !socket.open) return@launch
            if (System.currentTimeMillis() - lastHeard < heartbeatMs) return@launch
            probing = true
            try {
                request("ssap://audio/getStatus", timeoutMs = heartbeatTimeoutMs)
            } catch (e: Exception) {
                e.rethrowCancellation() // tidsavbrudd telles i request(); en feilmelding fra TV-en betyr at den lever
            } finally {
                probing = false
            }
        }
    }

    private fun onMessage(gen: Int, socket: Socket, raw: String) {
        if (!current(gen)) return
        lastHeard = System.currentTimeMillis()
        misses = 0
        val message = runCatching { JSONObject(raw) }.getOrNull() ?: return
        val id = message.optString("id")
        val waiting = pending.remove(id)
        if (waiting != null) {
            val payload = message.optJSONObject("payload")
            if (message.optString("type") == "error" || payload?.optBoolean("returnValue", true) == false) {
                log("LG: $id avvist (${message.optString("error").ifEmpty { payload?.optString("errorText") ?: "ukjent" }})")
                waiting.completeExceptionally(UserError("TV-en avviste kommandoen.", 502))
            } else {
                waiting.complete(payload)
            }
            return
        }
        if (id != "register_0") return
        when (message.optString("type")) {
            "registered" -> {
                pairingJob?.cancel()
                val key = message.optJSONObject("payload")?.optString("client-key")?.ifEmpty { null }
                val fp = socket.fingerprint
                host?.let { target ->
                    runCatching { keyStore.update(target, key = key, fingerprint = fp, rev = if (key != null) MANIFEST_REVISION else null) }
                        .onFailure { log("LG: kunne ikke lagre nøkkel (${it.message})") }
                }
                // Kontrollforbindelsen er godkjent: TV-en er klar (volum, apper …). Navigasjonen åpnes ved
                // siden av, og på nytt ved behov.
                ready = true
                status = READY
                code = null
                log("LG: paring godkjent, klar")
                scope.launch(state) {
                    try { ensurePointer() } catch (e: Exception) { e.rethrowCancellation() }
                }
                host?.let { target ->
                    scope.launch(state) {
                        if (!current(gen)) return@launch
                        rememberMac(target)
                        rememberModel()
                    }
                }
            }
            "error" -> {
                pairingJob?.cancel()
                log("LG: registrering avvist (${message.optString("error")})")
                status = REJECTED
            }
        }
    }

    private suspend fun connectLocked(target: String, auto: Auto? = null) {
        resetLocked()
        val gen = generation
        host = target
        status = auto?.message ?: CONNECTING
        val stored = keyStore.get(target)
        canWake = stored?.mac != null

        val (socket, isSecure) = try {
            openControl(
                target,
                stored?.fingerprint,
                onMessage = { s, raw -> onMessage(gen, s, raw) },
                onClose = { s -> controlLost(gen, s, target) },
            )
        } catch (e: CertificateMismatch) {
            log("LG: sertifikatet stemmer ikke med det som ble låst ved paring")
            if (current(gen)) {
                status = CERT_CHANGED
                code = "cert-changed"
            }
            return
        } catch (e: Throwable) {
            e.rethrowCancellation()
            if (!current(gen)) return
            if (auto != null) scheduleReconnect(target, auto.attempt + 1, auto.delays, auto.message) else status = UNREACHABLE
            return
        }
        if (!current(gen)) return closeSocket(socket)
        control = socket
        secure = isSecure
        lastHeard = System.currentTimeMillis()

        val payload = registrationPayload(stored)
        status = PAIRING
        socket.ws.send(JSONObject().put("type", "register").put("id", "register_0").put("payload", payload).toString())
        pairingJob = scope.launch(state) {
            delay(pairingTimeoutMs)
            if (!current(gen) || ready || status != PAIRING) return@launch
            status = PAIRING_TIMEOUT
            control = null
            closeSocket(socket)
        }
    }

    suspend fun connect(target: String) = withContext(state) { connectLocked(target) }

    /**
     * Kalles når appen kommer i forgrunnen eller nettverket kommer tilbake. Android fryser appen i
     * bakgrunnen, og TV-en lukker da forbindelsen uten at vi merker det. Sjekk at den lever, og koble
     * til på nytt med lagret nøkkel hvis ikke (ingen ny godkjenning på TV-en).
     */
    suspend fun ensureConnected(target: String) = withContext(state) {
        if (host == target && status in setOf(CONNECTING, PAIRING, PREPARING, WAKING)) return@withContext
        // Tilstander som krever at brukeren gjør noe, skal ikke gi nye forespørsler på TV-en av seg selv.
        if (host == target && status in setOf(CERT_CHANGED, REJECTED, PAIRING_TIMEOUT, NO_POINTER)) return@withContext
        if (ready && host == target) {
            // Navigasjonen åpnes på nytt ved behov; det holder at kontrollforbindelsen svarer.
            val alive = try {
                request("ssap://audio/getStatus", timeoutMs = 1500)
                true
            } catch (_: Exception) {
                false
            }
            if (alive) return@withContext
            log("LG: forbindelsen svarte ikke etter pause, kobler til igjen")
        } else {
            log("LG: kobler til igjen etter pause")
        }
        connectLocked(target, Auto(0, reconnectDelays, RECONNECTING))
    }

    /** I bakgrunnen: ikke bruk batteri på gjenoppkoblingsforsøk som Android uansett blokkerer. */
    suspend fun pauseReconnect() = withContext(state) {
        reconnectJob?.cancel()
        Unit
    }

    private suspend fun pressButton(name: String) {
        if (!ready) throw UserError(status, 409)
        val frame = "type:button\nname:$name\n\n"
        val socket = ensurePointer()
        if (socket.ws.send(frame)) return
        // send() gir false når OkHttp allerede vet at socketen er lukket: åpne en ny og prøv én gang til.
        pointerClosed(generation, socket)
        if (!ensurePointer().ws.send(frame)) throw UserError(POINTER_FAILED, 502)
    }

    suspend fun command(key: String) = withContext(state) {
        if (!ready) throw UserError(status, 409)
        BUTTONS[key]?.let { return@withContext pressButton(it) }
        if (key == "PlayPause") {
            // Én knapp: spør TV-en om noe spilles av, og send pause eller play etter det.
            var playing = lastPlay
            try {
                val state = request("ssap://com.webos.media/getForegroundAppInfo")
                    ?.optJSONArray("foregroundAppInfo")?.optJSONObject(0)?.optString("playState")
                if (!state.isNullOrEmpty()) playing = state == "playing"
            } catch (e: Exception) {
                e.rethrowCancellation()
                log("LG: fant ikke avspillingsstatus (${e.message}), veksler lokalt")
            }
            val next = if (playing) "Pause" else "Play"
            val (uri, payload) = REQUESTS.getValue(next)
            request(uri, payload)
            lastPlay = next == "Play"
            return@withContext
        }
        if (key == "Mute") {
            // Les faktisk lydstatus, slik at appen ikke kommer i utakt med den vanlige fjernkontrollen.
            try {
                val muted = request("ssap://audio/getStatus")?.optBoolean("mute") ?: false
                request("ssap://audio/setMute", JSONObject().put("mute", !muted))
            } catch (e: Exception) {
                e.rethrowCancellation()
                pressButton("MUTE")
            }
            return@withContext
        }
        val (uri, payload) = REQUESTS[key] ?: throw UserError("Denne kommandoen støttes ikke av LG.")
        request(uri, payload?.let { JSONObject(it.toString()) })
        Unit
    }

    suspend fun powerOn(target: String) = withContext(state) {
        val mac = keyStore.get(target)?.mac ?: throw UserError(NO_WAKE, 409)
        withContext(Dispatchers.IO) { Wol.send(mac, target) }
        resetLocked()
        host = target
        canWake = true
        scheduleReconnect(target, 0, wakeDelays, WAKING)
    }

    suspend fun text(value: String) = withContext(state) {
        if (!ready) throw UserError(status, 409)
        request("ssap://com.webos.service.ime/insertText", JSONObject().put("text", value).put("replace", 0))
        Unit
    }

    suspend fun apps(): List<App> = withContext(state) {
        if (!ready) throw UserError(status, 409)
        // Applisten kan ta noen sekunder på TV-er med mange apper.
        val points = request("ssap://com.webos.applicationManager/listLaunchPoints", timeoutMs = 10_000)?.optJSONArray("launchPoints") ?: JSONArray()
        val list = mutableListOf<App>()
        for (i in 0 until points.length()) {
            val point = points.optJSONObject(i) ?: continue
            try {
                val id = Validate.appId(point.optString("id"))
                val color = point.optString("bgColor").takeIf { Regex("^#[0-9a-fA-F]{6}$").matches(it) }
                list += App(
                    id,
                    point.optString("title").ifEmpty { id }.take(80),
                    system = point.optBoolean("systemApp", false),
                    color = color,
                    // largeIcon er skarpere på telefoner med høy oppløsning.
                    icon = point.optString("largeIcon").ifEmpty { point.optString("icon") }.ifEmpty { null },
                )
            } catch (_: UserError) {
                // hopp over ugyldige id-er
            }
            if (list.size >= Validate.MAX_APPS) break
        }
        apps = list
        list
    }

    /** Modellnavnet brukes som TV-navn når brukeren ikke har valgt et eget. */
    private suspend fun rememberModel() {
        try {
            val name = request("ssap://system/getSystemInfo")?.optString("modelName")?.trim()?.take(40)
            if (!name.isNullOrEmpty()) model = "LG $name"
        } catch (e: Exception) {
            e.rethrowCancellation()
            log("LG: fant ikke modellnavn (${e.message})")
        }
    }

    /** Henter et appikon, men bare fra TV-en selv (http eller https med TV-ens egne sertifikat). */
    suspend fun icon(id: String): ByteArray = withContext(state) {
        val url = apps.firstOrNull { it.id == id }?.icon ?: throw UserError("Fant ikke ikonet.", 404)
        val parsed = url.toHttpUrlOrNull() ?: throw UserError("Fant ikke ikonet.", 404)
        if (parsed.host != host) throw UserError("Fant ikke ikonet.", 404)
        withContext(Dispatchers.IO) {
            try {
                fetchIcon(parsed)
            } catch (e: Exception) {
                e.rethrowCancellation()
                // TV-er som bare har kryptert port, serverer de samme ressursene på https://…:3001.
                if (parsed.isHttps) throw e
                fetchIcon(parsed.newBuilder().scheme("https").port(3001).build())
            }
        }
    }

    private fun fetchIcon(url: okhttp3.HttpUrl): ByteArray {
        val client = if (url.isHttps) clientFor(null, AtomicReference(null)) else baseClient
        return client.newBuilder().callTimeout(3, TimeUnit.SECONDS).build()
            .newCall(Request.Builder().url(url).build()).execute().use { response ->
                if (!response.isSuccessful) throw UserError("TV-en ga ikke ut ikonet.", 502)
                val body = response.body ?: throw UserError("TV-en ga ikke ut ikonet.", 502)
                Icons.readLimited(body.byteStream())
            }
    }

    suspend fun launch(id: String) = withContext(state) {
        if (!ready) throw UserError(status, 409)
        if (apps.none { it.id == id }) throw UserError("Ukjent app.", 404)
        request("ssap://system.launcher/launch", JSONObject().put("id", id))
        Unit
    }

    private var inputList: List<Input> = emptyList()

    /** Henter inngangene (med appId, så kilden kan få navnet brukeren har gitt inngangen). Kjører på state. */
    private suspend fun loadInputs(): List<Input> {
        val devices = request("ssap://tv/getExternalInputList", timeoutMs = 8000)?.optJSONArray("devices") ?: JSONArray()
        val list = mutableListOf<Input>()
        val apps = mutableListOf<InputApp>()
        for (i in 0 until devices.length()) {
            val device = devices.optJSONObject(i) ?: continue
            val id = runCatching { Validate.inputId(device.optString("id")) }.getOrNull() ?: continue
            val input = Input(id, device.optString("label").ifEmpty { id }.take(60), device.optBoolean("connected", true))
            list += input
            device.optString("appId").take(120).ifEmpty { null }?.let { apps += InputApp(it, input.id, input.name) }
            if (list.size >= 24) break
        }
        inputList = list
        inputApps = apps
        return list
    }

    suspend fun inputs(): List<Input> = withContext(state) {
        if (!ready) throw UserError(status, 409)
        loadInputs()
    }

    suspend fun switchInput(id: String) = withContext(state) {
        if (!ready) throw UserError(status, 409)
        if (inputList.none { it.id == id }) throw UserError("Ukjent inngang.", 404)
        request("ssap://tv/switchInput", JSONObject().put("inputId", id))
        Unit
    }

    /** Spiller en YouTube-video på TV-en, som casting (contentTarget, som i homebridge-webos-tv). */
    suspend fun playYoutube(videoId: String) = withContext(state) {
        if (!ready) throw UserError(status, 409)
        val id = apps.firstOrNull { it.id.contains("youtube", ignoreCase = true) }?.id ?: YOUTUBE_APP_ID
        log("LG: spiller YouTube-video $videoId")
        request("ssap://system.launcher/launch", JSONObject().put("id", id).put("params", JSONObject().put("contentTarget", YouTube.tvVideoTarget(videoId))))
        Unit
    }

    fun forget(target: String) = keyStore.remove(target)
}
