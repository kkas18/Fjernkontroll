package no.fjern.app

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Stabil LG-forbindelse («kobler til, men faller ut»): falsk LG-TV på 127.0.0.1:3000 over ekte WebSocket.
 *  - TV-en lukker navigasjonen: appen er fortsatt klar, og neste knappetrykk åpner en ny pekersocket.
 *  - TV-en slutter å svare (halvåpen forbindelse): livstegn oppdager det, og appen kobler til på nytt.
 *  - Navigasjonen kan ikke åpnes: tydelig feil på piltaster, mens volum fortsatt virker.
 */
class LgStabilityLiveTest {
    private class FakeLg(var pointerPath: String = "ws://127.0.0.1:3000/pointer") {
        @Volatile var silent = false
        @Volatile var foreground = "com.webos.app.livetv"
        val controls = CopyOnWriteArrayList<WebSocket>()
        val pointers = CopyOnWriteArrayList<WebSocket>()
        val buttons = CopyOnWriteArrayList<String>()
        val uris = CopyOnWriteArrayList<String>()
        val server = MockWebServer().apply {
            dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val pointer = request.path.orEmpty().startsWith("/pointer")
                    return MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            if (pointer) pointers += webSocket else controls += webSocket
                        }
                        override fun onMessage(webSocket: WebSocket, text: String) {
                            if (pointer) { buttons += text; return }
                            if (silent) return
                            val message = JSONObject(text)
                            val id = message.optString("id")
                            if (message.optString("type") == "register") {
                                webSocket.send(JSONObject().put("type", "registered").put("id", id).put("payload", JSONObject().put("client-key", "k")).toString())
                                return
                            }
                            val uri = message.optString("uri")
                            uris += uri
                            val payload = when {
                                uri.endsWith("getPointerInputSocket") -> JSONObject().put("socketPath", pointerPath)
                                uri.endsWith("applicationManager/getForegroundAppInfo") -> JSONObject().put("appId", foreground)
                                uri.endsWith("getExternalInputList") -> JSONObject().put("devices", org.json.JSONArray()
                                    .put(JSONObject().put("id", "HDMI_1").put("label", "HDMI 1").put("appId", "com.webos.app.hdmi1"))
                                    .put(JSONObject().put("id", "HDMI_2").put("label", "Allente").put("appId", "com.webos.app.hdmi2")))
                                else -> JSONObject().put("returnValue", true)
                            }
                            webSocket.send(JSONObject().put("type", "response").put("id", id).put("payload", payload).toString())
                        }
                    })
                }
            }
        }
        fun start() = server.start(InetAddress.getByName("127.0.0.1"), 3000)
        fun stop() {
            (controls + pointers).forEach { runCatching { it.close(1000, null) } }
            runCatching { server.shutdown() }
        }
    }

    private suspend fun waitFor(timeoutMs: Long, condition: () -> Boolean): Boolean {
        val start = System.currentTimeMillis()
        while (!condition()) {
            if (System.currentTimeMillis() - start > timeoutMs) return false
            delay(20)
        }
        return true
    }

    private fun session(dir: File, logs: MutableList<String>, heartbeatMs: Long = LgSession.HEARTBEAT_MS, heartbeatTimeoutMs: Long = 5000) =
        LgSession(
            KeyStore(File(dir, "keys.json")), CoroutineScope(SupervisorJob() + Dispatchers.IO), { logs += it },
            reconnectDelays = listOf(100L, 200L, 400L, 800L),
            heartbeatMs = heartbeatMs,
            heartbeatTimeoutMs = heartbeatTimeoutMs,
        )

    @Test fun pointerClosedByTvIsReopenedOnNextButton() = runBlocking {
        val tv = FakeLg().apply { start() }
        val dir = Files.createTempDirectory("fjern").toFile()
        val logs = CopyOnWriteArrayList<String>()
        val lg = session(dir, logs)
        try {
            lg.connect("127.0.0.1")
            assertTrue("klar: ${lg.status} $logs", waitFor(5000) { lg.ready && tv.pointers.size == 1 })
            tv.pointers.first().close(1000, "TV-en lukker navigasjonen")
            delay(150)
            assertTrue("fortsatt klar etter at navigasjonen ble lukket: ${lg.status}", lg.ready)
            lg.command("Up")
            assertTrue("knappen kom fram på en ny pekersocket: $logs", waitFor(3000) { tv.buttons.any { it.contains("name:UP") } })
            assertTrue("ny pekersocket", tv.pointers.size >= 2)
            lg.command("VolumeUp")
            assertTrue(waitFor(2000) { tv.uris.contains("ssap://audio/volumeUp") })
        } finally {
            lg.disconnect(); delay(100); tv.stop(); dir.deleteRecursively()
        }
    }

    @Test fun silentTvIsDetectedAndReconnected() = runBlocking {
        val tv = FakeLg().apply { start() }
        val dir = Files.createTempDirectory("fjern").toFile()
        val logs = CopyOnWriteArrayList<String>()
        val lg = session(dir, logs, heartbeatMs = 0, heartbeatTimeoutMs = 200)
        try {
            lg.connect("127.0.0.1")
            assertTrue("klar: ${lg.status} $logs", waitFor(5000) { lg.ready })
            tv.silent = true // TV-en i hvilemodus, eller telefonen byttet Wi‑Fi-punkt
            lg.keepAlive()
            delay(400)
            assertTrue("ett uteblitt svar er ikke nok", lg.ready)
            lg.keepAlive()
            assertTrue("død forbindelse oppdaget: ${lg.status} $logs", waitFor(2000) { !lg.ready })
            tv.silent = false
            assertTrue("klar igjen: ${lg.status} $logs", waitFor(5000) { lg.ready })
            assertTrue("ny kontrollforbindelse", tv.controls.size >= 2)
            assertTrue(logs.any { it.contains("svarer ikke") })
        } finally {
            lg.disconnect(); delay(100); tv.stop(); dir.deleteRecursively()
        }
    }

    @Test fun pointerThatCannotOpenGivesClearErrorButVolumeWorks() = runBlocking {
        val tv = FakeLg(pointerPath = "ws://127.0.0.1:3999/pointer").apply { start() } // ingen lytter der
        val dir = Files.createTempDirectory("fjern").toFile()
        val logs = CopyOnWriteArrayList<String>()
        val lg = session(dir, logs)
        try {
            lg.connect("127.0.0.1")
            assertTrue("klar: ${lg.status} $logs", waitFor(5000) { lg.ready })
            try {
                lg.command("Up")
                fail("piltasten skulle feilet")
            } catch (e: UserError) {
                assertEquals(LgSession.POINTER_FAILED, e.message)
            }
            assertTrue("fortsatt klar", lg.ready)
            lg.command("VolumeUp")
            assertTrue(waitFor(2000) { tv.uris.contains("ssap://audio/volumeUp") })
        } finally {
            lg.disconnect(); delay(100); tv.stop(); dir.deleteRecursively()
        }
    }

    @Test fun sourceShowsTheNameOfTheHdmiInputTheTvIsShowing() = runBlocking {
        val tv = FakeLg().apply { start() }
        val dir = Files.createTempDirectory("fjern").toFile()
        val logs = CopyOnWriteArrayList<String>()
        val lg = session(dir, logs)
        try {
            lg.connect("127.0.0.1")
            assertTrue("klar: ${lg.status} $logs", waitFor(5000) { lg.ready })
            tv.foreground = "com.webos.app.hdmi2"
            lg.refreshSource()
            assertTrue("kilden er Allente: ${lg.source} $logs", waitFor(3000) { lg.source == LgSession.Source("HDMI_2", "Allente") })
            assertEquals("innganger til appen er uendret", listOf("HDMI 1", "Allente"), lg.inputs().map { it.name })
        } finally {
            lg.disconnect(); delay(100); tv.stop(); dir.deleteRecursively()
        }
    }

    @Test fun describeSourceFollowsTheSameRulesAsNode() {
        val inputs = listOf(LgSession.InputApp("com.webos.app.hdmi2", "HDMI_2", "Allente"))
        assertEquals(LgSession.Source("HDMI_2", "Allente"), LgSession.describeSource("com.webos.app.hdmi2", inputs))
        assertEquals(LgSession.Source("com.webos.app.hdmi3", "HDMI 3"), LgSession.describeSource("com.webos.app.hdmi3", inputs))
        assertEquals("Ekstern kilde", LgSession.describeSource("com.webos.app.externalinput.component", emptyList())?.name)
        listOf("netflix", "com.webos.app.livetv", "youtube.leanback.v4", "", null).forEach { assertEquals(null, LgSession.describeSource(it, inputs)) }
    }

    @Test fun pointerUrlsPreferEncryptedPortOnSecureTvs() {
        assertEquals(
            listOf("wss://192.168.1.42:3001/resources/abc/netinput.pointer.sock", "ws://192.168.1.42:3000/resources/abc/netinput.pointer.sock"),
            LgSession.pointerUrls("ws://192.168.1.42:3000/resources/abc/netinput.pointer.sock", secure = true),
        )
        assertEquals(listOf("ws://192.168.1.42:3000/p"), LgSession.pointerUrls("ws://192.168.1.42:3000/p", secure = false))
        assertEquals(listOf("wss://192.168.1.42:3001/p"), LgSession.pointerUrls("wss://192.168.1.42:3001/p", secure = true))
        assertTrue(LgSession.RECONNECT_DELAYS.sum() >= 4 * 60_000L)
        assertTrue(LgSession.RECONNECT_DELAYS.max() <= 30_000L)
    }
}
