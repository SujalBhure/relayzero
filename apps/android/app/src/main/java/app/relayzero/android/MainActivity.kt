package app.relayzero.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var relayServer: LocalRelayServer

    private class OpenWriteHandle(
        val pfd: ParcelFileDescriptor?,
        val channel: FileChannel,
        val mediaUri: Uri?,
        val legacyFile: File?,
        val displayPath: String
    )

    private class OpenReadHandle(
        val pfd: ParcelFileDescriptor,
        val fis: FileInputStream,
        val channel: FileChannel
    ) {
        fun closeQuietly() {
            try { channel.close() } catch (_: Throwable) {}
            try { fis.close() } catch (_: Throwable) {}
            try { pfd.close() } catch (_: Throwable) {}
        }
    }

    private val openWriters = ConcurrentHashMap<String, OpenWriteHandle>()
    private val openReaders = LinkedHashMap<String, OpenReadHandle>(16, 0.75f, true)
    private var pendingWebPermissionRequest: PermissionRequest? = null
    private var pendingFileChooserCallback: ValueCallback<Array<Uri>>? = null

    private val webFileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val cb = pendingFileChooserCallback
            pendingFileChooserCallback = null
            if (cb == null) return@registerForActivityResult
            if (result.resultCode != RESULT_OK || result.data == null) {
                cb.onReceiveValue(null)
                return@registerForActivityResult
            }
            val data = result.data!!
            val uris = ArrayList<Uri>()
            data.clipData?.let { clip ->
                for (i in 0 until clip.itemCount) {
                    clip.getItemAt(i).uri?.let { uris.add(it) }
                }
            }
            data.data?.let { if (uris.isEmpty()) uris.add(it) }
            cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
        }

    private val filePickerLauncher =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
            if (uris.isEmpty()) return@registerForActivityResult
            val arr = JSONArray()
            for (uri in uris) {
                try {
                    contentResolver.takePersistableUriPermission(
                        uri,
                        Intent.FLAG_GRANT_READ_URI_PERMISSION
                    )
                } catch (_: Throwable) {}
                val meta = queryUriMeta(uri)
                arr.put(JSONObject().apply {
                    put("uri", uri.toString())
                    put("name", meta.first)
                    put("size", meta.second)
                    put("mimeType", contentResolver.getType(uri) ?: "application/octet-stream")
                })
            }
            val js = "window.relayZeroAndroid?.onFilesPicked?.(${arr});"
            runOnUiThread { webView.evaluateJavascript(js, null) }
        }

    private val permissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { _ ->
            val pending = pendingWebPermissionRequest
            pendingWebPermissionRequest = null
            if (pending != null) {
                val hasCam = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
                    PackageManager.PERMISSION_GRANTED
                if (hasCam) {
                    pending.grant(pending.resources)
                } else {
                    pending.deny()
                }
            }
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        requestUsefulPermissions()

        relayServer = LocalRelayServer(assets, 8787)
        relayServer.start()

        webView = WebView(this)
        setContentView(webView)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }

        webView.addJavascriptInterface(AndroidBridge(), "relayZeroAndroid")
        webView.webViewClient = WebViewClient()
        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                val wantsVideo = request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                if (wantsVideo && ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.CAMERA
                    ) != PackageManager.PERMISSION_GRANTED
                ) {
                    runOnUiThread {
                        pendingWebPermissionRequest?.deny()
                        pendingWebPermissionRequest = request
                        permissionLauncher.launch(arrayOf(Manifest.permission.CAMERA))
                    }
                    return
                }
                runOnUiThread { request.grant(request.resources) }
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                if (filePathCallback == null) return false
                pendingFileChooserCallback?.onReceiveValue(null)
                pendingFileChooserCallback = filePathCallback
                return try {
                    val allowMulti =
                        fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        val accept = fileChooserParams?.acceptTypes?.firstOrNull { it.isNotBlank() }
                        type = accept ?: "*/*"
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMulti)
                    }
                    webFileChooserLauncher.launch(intent)
                    true
                } catch (_: Throwable) {
                    pendingFileChooserCallback = null
                    filePathCallback.onReceiveValue(null)
                    false
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        val initialHash = extractHashFromIntent(intent)
        val url = "http://127.0.0.1:${relayServer.boundPort}/$initialHash"
        webView.loadUrl(url)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val hash = extractHashFromIntent(intent)
        if (hash.isNotEmpty()) {
            webView.evaluateJavascript("window.location.hash='${hash.removePrefix("#")}';", null)
        }
    }

    override fun onDestroy() {
        synchronized(openReaders) {
            for (reader in openReaders.values) {
                reader.closeQuietly()
            }
            openReaders.clear()
        }
        for (entry in openWriters.values) {
            try { entry.channel.close() } catch (_: Throwable) {}
            try { entry.pfd?.close() } catch (_: Throwable) {}
        }
        openWriters.clear()
        pendingWebPermissionRequest?.deny()
        pendingWebPermissionRequest = null
        pendingFileChooserCallback?.onReceiveValue(null)
        pendingFileChooserCallback = null
        relayServer.stop()
        super.onDestroy()
    }

    private fun getOrOpenReader(uriString: String): OpenReadHandle? {
        synchronized(openReaders) {
            openReaders[uriString]?.let { existing ->
                if (existing.channel.isOpen) return existing
                openReaders.remove(uriString)
                existing.closeQuietly()
            }
            val pfd = contentResolver.openFileDescriptor(Uri.parse(uriString), "r") ?: return null
            val fis = FileInputStream(pfd.fileDescriptor)
            val handle = OpenReadHandle(pfd, fis, fis.channel)
            if (openReaders.size >= 16) {
                val eldestKey = openReaders.keys.firstOrNull()
                if (eldestKey != null) {
                    openReaders.remove(eldestKey)?.closeQuietly()
                }
            }
            openReaders[uriString] = handle
            return handle
        }
    }

    private fun extractHashFromIntent(intent: Intent?): String {
        val data = intent?.data ?: return ""
        val raw = data.toString()
        val match = Regex("([0-9a-fA-F]{64})").find(raw) ?: return ""
        return "#${match.groupValues[1].lowercase()}"
    }

    private fun requestUsefulPermissions() {
        val needed = ArrayList<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
            != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.CAMERA)
        }
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.P &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE)
            != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.WRITE_EXTERNAL_STORAGE)
        }
        if (needed.isNotEmpty()) {
            permissionLauncher.launch(needed.toTypedArray())
        }
    }

    private fun queryUriMeta(uri: Uri): Pair<String, Long> {
        var name = "file"
        var size = 0L
        contentResolver.query(uri, null, null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (nameIdx >= 0) name = cursor.getString(nameIdx) ?: name
                if (sizeIdx >= 0) size = cursor.getLong(sizeIdx)
            }
        }
        return name to size
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun isAndroidApp(): Boolean = true

        @JavascriptInterface
        fun getLanUrlsJson(): String = JSONArray(relayServer.lanHttpUrls()).toString()

        @JavascriptInterface
        fun pickFiles() {
            runOnUiThread { filePickerLauncher.launch(arrayOf("*/*")) }
        }

        @JavascriptInterface
        fun readUriSliceBase64(uriString: String, start: Long, end: Long): String {
            val length = (end - start).coerceAtLeast(0L).toInt()
            if (length == 0) return ""
            val reader = getOrOpenReader(uriString) ?: return ""
            synchronized(reader) {
                val buf = ByteBuffer.allocate(length)
                var pos = start
                while (buf.hasRemaining()) {
                    val n = reader.channel.read(buf, pos)
                    if (n <= 0) break
                    pos += n
                }
                return Base64.encodeToString(buf.array(), 0, buf.position(), Base64.NO_WRAP)
            }
        }

        @JavascriptInterface
        fun openWriteFile(transferId: String, fileId: String, relativePath: String): String {
            val cleanRel = relativePath.replace("\\", "/").trimStart('/')
            val parts = cleanRel.split("/").filter { it.isNotEmpty() && it != "." && it != ".." }
            val fileName = parts.lastOrNull() ?: "download"
            val subFolder = if (parts.size > 1) parts.dropLast(1).joinToString("/") else ""
            val handleId = UUID.randomUUID().toString()

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val relDir = if (subFolder.isEmpty()) "Download/RelayZero" else "Download/RelayZero/$subFolder"
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, fileName)
                    put(MediaStore.Downloads.RELATIVE_PATH, relDir)
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val itemUri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: throw IllegalStateException("Failed to create MediaStore download entry")
                val pfd = contentResolver.openFileDescriptor(itemUri, "rw")
                    ?: throw IllegalStateException("Failed to open download descriptor")
                val ch = java.io.FileOutputStream(pfd.fileDescriptor).channel
                val display = "$relDir/$fileName"
                openWriters[handleId] = OpenWriteHandle(pfd, ch, itemUri, null, display)
                return JSONObject().apply {
                    put("handleId", handleId)
                    put("targetPath", display)
                }.toString()
            } else {
                val baseDir = File(
                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                    if (subFolder.isEmpty()) "RelayZero" else "RelayZero/$subFolder"
                )
                baseDir.mkdirs()
                val outFile = File(baseDir, fileName)
                val raf = java.io.RandomAccessFile(outFile, "rw")
                val display = outFile.absolutePath
                openWriters[handleId] = OpenWriteHandle(null, raf.channel, null, outFile, display)
                return JSONObject().apply {
                    put("handleId", handleId)
                    put("targetPath", display)
                }.toString()
            }
        }

        @JavascriptInterface
        fun writeFileChunkBase64(handleId: String, offset: Long, base64Data: String) {
            val entry = openWriters[handleId] ?: return
            val bytes = Base64.decode(base64Data, Base64.DEFAULT)
            val buf = ByteBuffer.wrap(bytes)
            var pos = offset
            while (buf.hasRemaining()) {
                pos += entry.channel.write(buf, pos)
            }
        }

        @JavascriptInterface
        fun closeWriteFile(handleId: String, abort: Boolean) {
            val entry = openWriters.remove(handleId) ?: return
            try {
                if (!abort) entry.channel.force(false)
            } catch (_: Throwable) {}
            try { entry.channel.close() } catch (_: Throwable) {}
            try { entry.pfd?.close() } catch (_: Throwable) {}
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && entry.mediaUri != null) {
                if (abort) {
                    contentResolver.delete(entry.mediaUri, null, null)
                } else {
                    val values = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                    contentResolver.update(entry.mediaUri, values, null, null)
                }
            } else if (abort && entry.legacyFile != null) {
                entry.legacyFile.delete()
            }
        }

        @JavascriptInterface
        fun setTransferActive(active: Boolean, title: String, detail: String) {
            val intent = Intent(this@MainActivity, TransferForegroundService::class.java).apply {
                if (active) {
                    action = TransferForegroundService.ACTION_START_OR_UPDATE
                    putExtra(TransferForegroundService.EXTRA_TITLE, title)
                    putExtra(TransferForegroundService.EXTRA_DETAIL, detail)
                } else {
                    action = TransferForegroundService.ACTION_STOP
                }
            }
            if (active) {
                ContextCompat.startForegroundService(this@MainActivity, intent)
            } else {
                startService(intent)
            }
        }
    }
}
