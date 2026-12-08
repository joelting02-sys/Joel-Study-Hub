from pathlib import Path


def patch_manifest() -> None:
    manifest = Path("src-tauri/gen/android/app/src/main/AndroidManifest.xml")
    text = manifest.read_text(encoding="utf-8")

    header_inserts = []
    if "android.permission.CAMERA" not in text:
        header_inserts.append('<uses-permission android:name="android.permission.CAMERA" />')
    if "android.permission.ACCESS_NETWORK_STATE" not in text:
        header_inserts.append(
            '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />'
        )
    if "android.hardware.camera" not in text:
        header_inserts.append(
            '<uses-feature android:name="android.hardware.camera" android:required="false" />'
        )
    if "android.hardware.camera.autofocus" not in text:
        header_inserts.append(
            '<uses-feature android:name="android.hardware.camera.autofocus" android:required="false" />'
        )
    if "android.media.action.IMAGE_CAPTURE" not in text:
        header_inserts.append(
            '<queries>\n        <intent>\n            <action android:name="android.media.action.IMAGE_CAPTURE" />\n        </intent>\n    </queries>'
        )
    if header_inserts:
        text = text.replace(
            "<application",
            "\n    ".join(header_inserts) + "\n    <application",
            1,
        )

    if 'android:usesCleartextTraffic="${usesCleartextTraffic}"' in text:
        text = text.replace(
            'android:usesCleartextTraffic="${usesCleartextTraffic}"',
            'android:usesCleartextTraffic="true"',
        )
    elif "android:usesCleartextTraffic" not in text:
        text = text.replace(
            "<application",
            '<application android:usesCleartextTraffic="true"',
            1,
        )

    manifest.write_text(text, encoding="utf-8")
    print("=== Patched AndroidManifest.xml ===")
    print(text)


def patch_gradle() -> None:
    gradle = Path("src-tauri/gen/android/app/build.gradle.kts")
    if gradle.exists():
        gtext = gradle.read_text(encoding="utf-8")
        gtext = gtext.replace(
            'manifestPlaceholders["usesCleartextTraffic"] = "false"',
            'manifestPlaceholders["usesCleartextTraffic"] = "true"',
        )
        gradle.write_text(gtext, encoding="utf-8")


def patch_main_activity() -> None:
    main_activities = list(
        Path("src-tauri/gen/android/app/src/main/java").rglob("MainActivity.kt")
    )
    if not main_activities:
        print("Warning: MainActivity.kt not found")
        return

    ma = main_activities[0]
    ma_lines = ma.read_text(encoding="utf-8").splitlines()
    pkg_line = next(
        (ln for ln in ma_lines if ln.startswith("package ")),
        "package com.joel.studyhub",
    )
    patched_kt = f"""{pkg_line}

import android.Manifest
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Message
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

class MainActivity : TauriActivity() {{
    private var pendingCameraPermissionRequest: PermissionRequest? = null
    private val cameraPermissionReqCode = 2048

    override fun onWebViewCreate(webView: WebView) {{
        super.onWebViewCreate(webView)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {{
            val baseClient = webView.webChromeClient
            webView.webChromeClient = object : WebChromeClient() {{
                override fun onPermissionRequest(request: PermissionRequest?) {{
                    if (request == null) return
                    val needsCamera = request.resources?.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE) == true
                    if (needsCamera) {{
                        if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {{
                            request.grant(request.resources)
                        }} else {{
                            pendingCameraPermissionRequest?.deny()
                            pendingCameraPermissionRequest = request
                            ActivityCompat.requestPermissions(
                                this@MainActivity,
                                arrayOf(Manifest.permission.CAMERA),
                                cameraPermissionReqCode
                            )
                        }}
                    }} else if (baseClient != null) {{
                        baseClient.onPermissionRequest(request)
                    }} else {{
                        super.onPermissionRequest(request)
                    }}
                }}

                override fun onPermissionRequestCanceled(request: PermissionRequest?) {{
                    if (pendingCameraPermissionRequest == request) {{
                        pendingCameraPermissionRequest = null
                    }}
                    baseClient?.onPermissionRequestCanceled(request)
                }}

                override fun onShowFileChooser(
                    view: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {{
                    return baseClient?.onShowFileChooser(view, filePathCallback, fileChooserParams)
                        ?: super.onShowFileChooser(view, filePathCallback, fileChooserParams)
                }}

                override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {{
                    return baseClient?.onConsoleMessage(consoleMessage) ?: super.onConsoleMessage(consoleMessage)
                }}

                override fun onProgressChanged(view: WebView?, newProgress: Int) {{
                    baseClient?.onProgressChanged(view, newProgress) ?: super.onProgressChanged(view, newProgress)
                }}

                override fun onReceivedTitle(view: WebView?, title: String?) {{
                    baseClient?.onReceivedTitle(view, title) ?: super.onReceivedTitle(view, title)
                }}

                override fun onJsAlert(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {{
                    return baseClient?.onJsAlert(view, url, message, result) ?: super.onJsAlert(view, url, message, result)
                }}

                override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {{
                    return baseClient?.onJsConfirm(view, url, message, result) ?: super.onJsConfirm(view, url, message, result)
                }}

                override fun onJsPrompt(
                    view: WebView?,
                    url: String?,
                    message: String?,
                    defaultValue: String?,
                    result: JsPromptResult?
                ): Boolean {{
                    return baseClient?.onJsPrompt(view, url, message, defaultValue, result)
                        ?: super.onJsPrompt(view, url, message, defaultValue, result)
                }}

                override fun onGeolocationPermissionsShowPrompt(
                    origin: String?,
                    callback: GeolocationPermissions.Callback?
                ) {{
                    baseClient?.onGeolocationPermissionsShowPrompt(origin, callback)
                        ?: super.onGeolocationPermissionsShowPrompt(origin, callback)
                }}

                override fun onCreateWindow(
                    view: WebView?,
                    isDialog: Boolean,
                    isUserGesture: Boolean,
                    resultMsg: Message?
                ): Boolean {{
                    return baseClient?.onCreateWindow(view, isDialog, isUserGesture, resultMsg)
                        ?: super.onCreateWindow(view, isDialog, isUserGesture, resultMsg)
                }}

                override fun onCloseWindow(window: WebView?) {{
                    baseClient?.onCloseWindow(window) ?: super.onCloseWindow(window)
                }}

                override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {{
                    baseClient?.onShowCustomView(view, callback) ?: super.onShowCustomView(view, callback)
                }}

                override fun onHideCustomView() {{
                    baseClient?.onHideCustomView() ?: super.onHideCustomView()
                }}

                override fun getDefaultVideoPoster(): Bitmap? {{
                    return baseClient?.defaultVideoPoster ?: super.getDefaultVideoPoster()
                }}
            }}
        }}
    }}

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {{
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == cameraPermissionReqCode) {{
            val req = pendingCameraPermissionRequest
            pendingCameraPermissionRequest = null
            if (req != null) {{
                if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {{
                    req.grant(req.resources)
                }} else {{
                    req.deny()
                }}
            }}
        }}
    }}
}}
"""
    ma.write_text(patched_kt, encoding="utf-8")
    print("=== Patched MainActivity.kt ===")
    print(patched_kt)


if __name__ == "__main__":
    patch_manifest()
    patch_gradle()
    patch_main_activity()
