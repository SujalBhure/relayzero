package app.relayzero.android

import android.content.res.AssetManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.IOException
import java.io.OutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.Base64
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * Pure-Kotlin embedded HTTP + multi-lane RFC6455 WebSocket RelayZero server.
 * Zero 1 GB caps, zero speed throttling, supports TCP_NODELAY and parallel lanes.
 */
class LocalRelayServer(private val assets: AssetManager, private val requestedPort: Int = 8787) {

    private val executor = Executors.newCachedThreadPool()
    private var serverSocket: ServerSocket? = null
    private var udpSocket: DatagramSocket? = null
    @Volatile private var running = false
    var boundPort: Int = requestedPort
        private set

    private class PeerEntry(
        val sessionId: String,
        val prefixHex: String,
        val role: String,
        val primary: WsClient
    ) {
        val dataLanes = CopyOnWriteArrayList<WsClient>()
        val rr = AtomicInteger(0)

        fun pickOutput(): WsClient =
            if (dataLanes.isEmpty()) primary
            else dataLanes[Math.abs(rr.getAndIncrement()) % dataLanes.size]
    }

    private class Room(val discoveryId: String, val prefixHex: String) {
        val peers = ConcurrentHashMap<String, PeerEntry>()
    }

    private class DeviceEntry(
        val pubKey: String,
        val name: String,
        val platform: String,
        val client: WsClient,
        val watched: MutableSet<String> = Collections.synchronizedSet(HashSet())
    )

    private val rooms = ConcurrentHashMap<String, Room>()
    private val roomsByPrefix = ConcurrentHashMap<String, Room>()
    private val devices = ConcurrentHashMap<String, DeviceEntry>()

    fun start() {
        if (running) return
        running = true
        executor.execute {
            try {
                val ss = try {
                    ServerSocket(requestedPort)
                } catch (_: IOException) {
                    ServerSocket(0)
                }
                serverSocket = ss
                boundPort = ss.localPort
                startUdpDiscovery()
                while (running) {
                    val sock = ss.accept()
                    sock.tcpNoDelay = true
                    sock.sendBufferSize = 512 * 1024
                    sock.receiveBufferSize = 512 * 1024
                    executor.execute { handleClient(sock) }
                }
            } catch (_: Throwable) {
                // Stopped
            }
        }
    }

    fun stop() {
        running = false
        try { udpSocket?.close() } catch (_: Throwable) {}
        udpSocket = null
        try {
            serverSocket?.close()
        } catch (_: Throwable) {}
        serverSocket = null
    }

    private fun startUdpDiscovery() {
        executor.execute {
            try {
                val ds = DatagramSocket(48787).apply { broadcast = true }
                udpSocket = ds
                val buf = ByteArray(512)
                while (running && !ds.isClosed) {
                    val pkt = DatagramPacket(buf, buf.size)
                    ds.receive(pkt)
                    val msg = String(pkt.data, 0, pkt.length, Charsets.UTF_8).trim()
                    if (!msg.startsWith("RELAYZERO_WHO:")) continue
                    val discId = msg.removePrefix("RELAYZERO_WHO:").lowercase()
                    val room = rooms[discId] ?: continue
                    val hasSender = room.peers.values.any { it.role == "sender" }
                    if (!hasSender) continue
                    val replyBytes = "RELAYZERO_HERE:$boundPort:$discId".toByteArray(Charsets.UTF_8)
                    val replyPkt = DatagramPacket(replyBytes, replyBytes.size, pkt.address, pkt.port)
                    ds.send(replyPkt)
                }
            } catch (_: Throwable) {
                // Non-fatal if UDP discovery port unavailable
            }
        }
    }

    private fun discoverLanSenders(discoveryId: String, timeoutMs: Int = 900): List<String> {
        val found = LinkedHashSet<String>()
        val cleanId = discoveryId.trim().lowercase()
        if (cleanId.length != 64) return emptyList()

        val localRoom = rooms[cleanId]
        if (localRoom != null && localRoom.peers.values.any { it.role == "sender" }) {
            found.add("ws://127.0.0.1:$boundPort")
        }

        try {
            DatagramSocket().use { ds ->
                ds.broadcast = true
                ds.soTimeout = 200
                val msg = "RELAYZERO_WHO:$cleanId".toByteArray(Charsets.UTF_8)
                val targets = LinkedHashSet<InetAddress>()
                targets.add(InetAddress.getByName("255.255.255.255"))
                try {
                    for (iface in Collections.list(NetworkInterface.getNetworkInterfaces())) {
                        if (iface.isLoopback || !iface.isUp) continue
                        for (ia in iface.interfaceAddresses) {
                            ia.broadcast?.let { targets.add(it) }
                        }
                    }
                } catch (_: Throwable) {}

                for (target in targets) {
                    try {
                        ds.send(DatagramPacket(msg, msg.size, target, 48787))
                    } catch (_: Throwable) {}
                }

                val deadline = System.currentTimeMillis() + timeoutMs
                val buf = ByteArray(512)
                while (System.currentTimeMillis() < deadline) {
                    try {
                        val pkt = DatagramPacket(buf, buf.size)
                        ds.receive(pkt)
                        val txt = String(pkt.data, 0, pkt.length, Charsets.UTF_8).trim()
                        if (txt.startsWith("RELAYZERO_HERE:")) {
                            val parts = txt.split(":")
                            val port = parts.getOrNull(1)?.toIntOrNull() ?: continue
                            val respId = parts.getOrNull(2)?.lowercase() ?: continue
                            if (respId == cleanId && port > 0) {
                                found.add("ws://${pkt.address.hostAddress}:$port")
                            }
                        }
                    } catch (_: java.net.SocketTimeoutException) {
                        // continue until deadline
                    }
                }
            }
        } catch (_: Throwable) {}

        return found.toList()
    }

    fun lanHttpUrls(): List<String> {
        val scored = ArrayList<Pair<String, Int>>()
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces()
            for (iface in Collections.list(ifaces)) {
                if (iface.isLoopback || !iface.isUp) continue
                val name = iface.name.lowercase()
                if (name.startsWith("dummy") || name.startsWith("rmnet") || name.startsWith("tun")) continue
                for (addr in Collections.list(iface.inetAddresses)) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val ip = addr.hostAddress ?: continue
                        if (ip.startsWith("169.254.")) continue
                        var score = 0
                        if (name.startsWith("wlan") || name.startsWith("ap")) score += 100
                        if (ip.startsWith("192.168.")) score += 50
                        else if (ip.startsWith("10.")) score += 30
                        scored.add("http://$ip:$boundPort" to score)
                    }
                }
            }
        } catch (_: Throwable) {}
        scored.sortByDescending { it.second }
        return scored.map { it.first }
    }

    private fun handleClient(socket: Socket) {
        try {
            val input = BufferedInputStream(socket.getInputStream(), 65536)
            val output = socket.getOutputStream()
            val headers = readHttpHeaders(input) ?: run {
                socket.close()
                return
            }

            val firstLine = headers.firstOrNull() ?: return
            val parts = firstLine.split(" ")
            val fullTarget = parts.getOrNull(1) ?: "/"
            val path = fullTarget.substringBefore("?")
            val query = fullTarget.substringAfter("?", "")
            val wsKey = headers.firstOrNull { it.startsWith("Sec-WebSocket-Key:", ignoreCase = true) }
                ?.substringAfter(":")?.trim()

            if (wsKey != null) {
                val accept = Base64.getEncoder().encodeToString(
                    MessageDigest.getInstance("SHA-1")
                        .digest("${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11".toByteArray(Charsets.UTF_8))
                )
                val handshake = ("HTTP/1.1 101 Switching Protocols\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Accept: $accept\r\n\r\n").toByteArray(Charsets.UTF_8)
                synchronized(output) {
                    output.write(handshake)
                    output.flush()
                }
                val wsClient = WsClient(socket, output)
                runWebSocketLoop(wsClient, input)
                return
            }

            serveHttp(path, query, output)
            socket.close()
        } catch (_: Throwable) {
            try { socket.close() } catch (_: Throwable) {}
        }
    }

    private fun readHttpHeaders(input: BufferedInputStream): List<String>? {
        val lines = ArrayList<String>()
        val sb = StringBuilder()
        while (true) {
            val b = input.read()
            if (b == -1) return null
            if (b == '\n'.code) {
                val line = sb.toString().trimEnd('\r')
                sb.setLength(0)
                if (line.isEmpty()) break
                lines.add(line)
            } else {
                sb.append(b.toChar())
            }
        }
        return lines
    }

    private fun serveHttp(rawPath: String, rawQuery: String, output: OutputStream) {
        if (rawPath == "/health") {
            val body = JSONObject().apply {
                put("ok", true)
                put("service", "relayzero-android-relay")
                put("activeRooms", rooms.size)
            }.toString().toByteArray(Charsets.UTF_8)
            writeHttpResponse(output, 200, "application/json; charset=utf-8", body)
            return
        }
        if (rawPath == "/discover") {
            val disc = rawQuery.split("&")
                .firstOrNull { it.startsWith("discoveryId=") }
                ?.substringAfter("=")
                ?.trim()
                ?: ""
            val urls = discoverLanSenders(disc)
            val body = JSONObject().apply {
                put("wsUrls", JSONArray(urls))
            }.toString().toByteArray(Charsets.UTF_8)
            writeHttpResponse(output, 200, "application/json; charset=utf-8", body)
            return
        }
        if (rawPath == "/limits.json") {
            val body = JSONObject().apply {
                put("maxTransferBytes", JSONObject.NULL)
                put("maxWebLinkBytes", JSONObject.NULL)
                put("throttleBytesPerSec", JSONObject.NULL)
                put("maxLanes", 4)
                put("unlimited", true)
                put("proFeaturesFree", true)
            }.toString().toByteArray(Charsets.UTF_8)
            writeHttpResponse(output, 200, "application/json; charset=utf-8", body)
            return
        }
        if (rawPath == "/info.json") {
            val urls = lanHttpUrls()
            val body = JSONObject().apply {
                put("port", boundPort)
                put("lanHttpUrls", JSONArray(urls))
            }.toString().toByteArray(Charsets.UTF_8)
            writeHttpResponse(output, 200, "application/json; charset=utf-8", body)
            return
        }

        val rel = if (rawPath == "/" || rawPath.isEmpty()) "index.html" else rawPath.trimStart('/')
        val safePath = "web/$rel"
        val assetBytes = try {
            assets.open(safePath).use { it.readBytes() }
        } catch (_: IOException) {
            assets.open("web/index.html").use { it.readBytes() }
        }
        val mime = when {
            rel.endsWith(".html") -> "text/html; charset=utf-8"
            rel.endsWith(".js") || rel.endsWith(".mjs") -> "application/javascript; charset=utf-8"
            rel.endsWith(".css") -> "text/css; charset=utf-8"
            rel.endsWith(".svg") -> "image/svg+xml"
            rel.endsWith(".png") -> "image/png"
            rel.endsWith(".json") -> "application/json; charset=utf-8"
            else -> "application/octet-stream"
        }
        writeHttpResponse(output, 200, mime, assetBytes)
    }

    private fun writeHttpResponse(output: OutputStream, status: Int, mime: String, body: ByteArray) {
        val header = ("HTTP/1.1 $status OK\r\n" +
            "Content-Type: $mime\r\n" +
            "Content-Length: ${body.size}\r\n" +
            "Connection: close\r\n" +
            "Access-Control-Allow-Origin: *\r\n" +
            "Cache-Control: no-cache\r\n\r\n").toByteArray(Charsets.UTF_8)
        output.write(header)
        output.write(body)
        output.flush()
    }

    private inner class WsClient(val socket: Socket, private val output: OutputStream) {
        val roomMemberships = CopyOnWriteArrayList<Pair<String, String>>()
        var laneMembership: Pair<String, String>? = null
        var deviceKey: String? = null

        fun sendText(text: String) {
            sendFrame(0x1, text.toByteArray(Charsets.UTF_8))
        }

        fun sendBinary(bytes: ByteArray) {
            sendFrame(0x2, bytes)
        }

        fun sendPong(payload: ByteArray) {
            sendFrame(0xA, payload)
        }

        private fun sendFrame(opcode: Int, payload: ByteArray) {
            synchronized(output) {
                if (socket.isClosed) return
                val len = payload.size
                val header = when {
                    len <= 125 -> byteArrayOf((0x80 or opcode).toByte(), len.toByte())
                    len <= 65535 -> byteArrayOf(
                        (0x80 or opcode).toByte(),
                        126.toByte(),
                        ((len ushr 8) and 0xFF).toByte(),
                        (len and 0xFF).toByte()
                    )
                    else -> {
                        val l = len.toLong()
                        byteArrayOf(
                            (0x80 or opcode).toByte(),
                            127.toByte(),
                            ((l ushr 56) and 0xFF).toByte(),
                            ((l ushr 48) and 0xFF).toByte(),
                            ((l ushr 40) and 0xFF).toByte(),
                            ((l ushr 32) and 0xFF).toByte(),
                            ((l ushr 24) and 0xFF).toByte(),
                            ((l ushr 16) and 0xFF).toByte(),
                            ((l ushr 8) and 0xFF).toByte(),
                            (l and 0xFF).toByte()
                        )
                    }
                }
                output.write(header)
                output.write(payload)
                output.flush()
            }
        }
    }

    private fun runWebSocketLoop(client: WsClient, rawIn: BufferedInputStream) {
        val din = DataInputStream(rawIn)
        val fragBuf = ByteArrayOutputStream()
        var fragOpcode = -1

        try {
            while (running && !client.socket.isClosed) {
                val b0 = din.read()
                if (b0 == -1) break
                val b1 = din.read()
                if (b1 == -1) break

                val fin = (b0 and 0x80) != 0
                val opcode = b0 and 0x0F
                val masked = (b1 and 0x80) != 0
                var len = (b1 and 0x7F).toLong()
                if (len == 126L) {
                    len = din.readUnsignedShort().toLong()
                } else if (len == 127L) {
                    len = din.readLong()
                }
                if (len < 0L || len > 8L * 1024L * 1024L) break
                val maskKey = if (masked) ByteArray(4).also { din.readFully(it) } else null
                val payload = ByteArray(len.toInt())
                din.readFully(payload)
                if (maskKey != null) {
                    for (i in payload.indices) {
                        payload[i] = (payload[i].toInt() xor maskKey[i and 3].toInt()).toByte()
                    }
                }

                when (opcode) {
                    0x8 -> break // Close
                    0x9 -> client.sendPong(payload) // Ping
                    0xA -> {} // Pong
                    0x1, 0x2 -> {
                        if (fin) {
                            handleWsMessage(client, opcode, payload)
                        } else {
                            fragOpcode = opcode
                            fragBuf.reset()
                            fragBuf.write(payload)
                        }
                    }
                    0x0 -> {
                        fragBuf.write(payload)
                        if (fin && fragOpcode != -1) {
                            handleWsMessage(client, fragOpcode, fragBuf.toByteArray())
                            fragBuf.reset()
                            fragOpcode = -1
                        }
                    }
                }
            }
        } catch (_: Throwable) {
            // Connection ended
        } finally {
            cleanupWsClient(client)
            try { client.socket.close() } catch (_: Throwable) {}
        }
    }

    private fun handleWsMessage(client: WsClient, opcode: Int, payload: ByteArray) {
        if (opcode == 0x2) {
            if (payload.size < 49 || payload[0] != 0x52.toByte()) return
            val discPrefix = bytesToHex(payload, 1, 17)
            val fromPrefix = bytesToHex(payload, 17, 33)
            val toPrefix = bytesToHex(payload, 33, 49)
            val room = roomsByPrefix[discPrefix] ?: return
            val sender = room.peers[fromPrefix] ?: return
            if (sender.primary !== client && !sender.dataLanes.contains(client)) return
            val target = room.peers[toPrefix] ?: return
            target.pickOutput().sendBinary(payload)
            return
        }

        val json = try {
            JSONObject(String(payload, Charsets.UTF_8))
        } catch (_: Throwable) {
            return
        }

        when (json.optString("type")) {
            "ping" -> {
                client.sendText(JSONObject().apply {
                    put("type", "pong")
                    put("ts", json.optLong("ts"))
                }.toString())
            }
            "check-room" -> {
                val disc = json.optString("discoveryId").lowercase()
                val room = rooms[disc]
                val peers = room?.peers?.values?.toList() ?: emptyList()
                client.sendText(JSONObject().apply {
                    put("type", "room-status")
                    put("discoveryId", disc)
                    put("hasSender", peers.any { it.role == "sender" })
                    put("peerCount", peers.size)
                }.toString())
            }
            "join-room" -> {
                val disc = json.optString("discoveryId").lowercase()
                val sess = json.optString("sessionId").lowercase()
                val role = json.optString("role")
                if (disc.length != 64 || sess.length != 32) return
                val prefix = disc.substring(0, 32)
                val room = rooms.computeIfAbsent(disc) {
                    Room(disc, prefix).also { roomsByPrefix[prefix] = it }
                }
                val existing = JSONArray()
                for (p in room.peers.values) {
                    existing.put(JSONObject().apply {
                        put("sessionId", p.sessionId)
                        put("role", p.role)
                    })
                }
                val entry = PeerEntry(sess, sess, role, client)
                room.peers[sess] = entry
                client.roomMemberships.add(disc to sess)

                client.sendText(JSONObject().apply {
                    put("type", "room-peers")
                    put("discoveryId", disc)
                    put("peers", existing)
                }.toString())

                val joinedMsg = JSONObject().apply {
                    put("type", "peer-joined")
                    put("discoveryId", disc)
                    put("sessionId", sess)
                    put("role", role)
                }.toString()
                for (other in room.peers.values) {
                    if (other.sessionId != sess) other.primary.sendText(joinedMsg)
                }
            }
            "join-data-lane" -> {
                val disc = json.optString("discoveryId").lowercase()
                val sess = json.optString("sessionId").lowercase()
                val peer = rooms[disc]?.peers?.get(sess) ?: return
                if (!peer.dataLanes.contains(client)) {
                    peer.dataLanes.add(client)
                    client.laneMembership = disc to sess
                }
            }
            "leave-room" -> {
                val disc = json.optString("discoveryId").lowercase()
                val sess = json.optString("sessionId").lowercase()
                removePeer(disc, sess, client)
            }
            "relay-signal" -> {
                val disc = json.optString("discoveryId").lowercase()
                val from = json.optString("fromSessionId").lowercase()
                val to = json.optString("toSessionId").lowercase()
                val room = rooms[disc] ?: return
                val fromPeer = room.peers[from] ?: return
                if (fromPeer.primary !== client) return
                val target = room.peers[to] ?: return
                target.primary.sendText(JSONObject().apply {
                    put("type", "relay-signal")
                    put("discoveryId", disc)
                    put("fromSessionId", from)
                    put("payload", json.optJSONObject("payload") ?: JSONObject())
                }.toString())
            }
            "register-device" -> {
                val key = json.optString("devicePubKeyHex").lowercase()
                if (key.length < 32) return
                val name = json.optString("deviceName")
                val platform = json.optString("platform")
                val watched = devices[key]?.watched ?: Collections.synchronizedSet(HashSet())
                devices[key] = DeviceEntry(key, name, platform, client, watched)
                client.deviceKey = key
                broadcastPresence()
            }
            "watch-devices" -> {
                val key = client.deviceKey ?: return
                val dev = devices[key] ?: return
                val arr = json.optJSONArray("devicePubKeys") ?: return
                dev.watched.clear()
                for (i in 0 until arr.length()) dev.watched.add(arr.optString(i))
                pushPresence(dev)
            }
            "send-invite" -> {
                val fromKey = client.deviceKey ?: return
                if (fromKey != json.optString("fromDevicePubKeyHex")) return
                val target = devices[json.optString("toDevicePubKeyHex")] ?: return
                target.client.sendText(JSONObject().apply {
                    put("type", "device-invite")
                    put("fromDevicePubKeyHex", fromKey)
                    put("fromDeviceName", json.optString("fromDeviceName"))
                    put("fromPlatform", json.optString("fromPlatform"))
                    put("joinCode", json.optString("joinCode"))
                    put("fileCount", json.optInt("fileCount"))
                    put("textCount", json.optInt("textCount"))
                    put("totalBytes", json.optLong("totalBytes"))
                }.toString())
            }
        }
    }

    private fun pushPresence(dev: DeviceEntry) {
        val online = JSONArray()
        synchronized(dev.watched) {
            for (k in dev.watched) {
                if (devices.containsKey(k)) online.put(k)
            }
        }
        dev.client.sendText(JSONObject().apply {
            put("type", "device-presence")
            put("online", online)
        }.toString())
    }

    private fun broadcastPresence() {
        for (dev in devices.values) {
            if (dev.watched.isNotEmpty()) pushPresence(dev)
        }
    }

    private fun removePeer(disc: String, sess: String, client: WsClient) {
        val room = rooms[disc] ?: return
        val peer = room.peers[sess] ?: return
        if (peer.primary !== client) return
        room.peers.remove(sess)
        for (lane in peer.dataLanes) {
            try { lane.socket.close() } catch (_: Throwable) {}
        }
        val leftMsg = JSONObject().apply {
            put("type", "peer-left")
            put("discoveryId", disc)
            put("sessionId", sess)
        }.toString()
        for (other in room.peers.values) other.primary.sendText(leftMsg)
        if (room.peers.isEmpty()) {
            rooms.remove(disc)
            roomsByPrefix.remove(room.prefixHex)
        }
    }

    private fun cleanupWsClient(client: WsClient) {
        client.laneMembership?.let { (disc, sess) ->
            rooms[disc]?.peers?.get(sess)?.dataLanes?.remove(client)
        }
        for ((disc, sess) in client.roomMemberships) {
            removePeer(disc, sess, client)
        }
        client.deviceKey?.let { key ->
            val current = devices[key]
            if (current?.client === client) {
                devices.remove(key)
                broadcastPresence()
            }
        }
    }

    private fun bytesToHex(bytes: ByteArray, start: Int, end: Int): String {
        val sb = StringBuilder((end - start) * 2)
        for (i in start until end) {
            val v = bytes[i].toInt() and 0xFF
            sb.append(HEX_CHARS[v ushr 4]).append(HEX_CHARS[v and 0x0F])
        }
        return sb.toString()
    }

    companion object {
        private val HEX_CHARS = "0123456789abcdef".toCharArray()
    }
}
