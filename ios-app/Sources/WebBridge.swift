import Foundation
import SwiftUI
import UIKit
import WebKit

struct WebBridgeView: UIViewRepresentable {
    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.userContentController.add(context.coordinator, name: "spoofer")
        config.allowsInlineMediaPlayback = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 11 / 255, green: 17 / 255, blue: 32 / 255, alpha: 1)
        webView.scrollView.bounces = false
        webView.uiDelegate = context.coordinator

        context.coordinator.webView = webView

        if let htmlURL = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "web") {
            webView.loadFileURL(htmlURL, allowingReadAccessTo: htmlURL.deletingLastPathComponent())
        }
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKScriptMessageHandler, WKUIDelegate {
        weak var webView: WKWebView?
        private let engine = LocationSimEngine()
        private let store = LocalStore()

        override init() {
            super.init()
            engine.onStatusChange = { [weak self] status in
                self?.pushStatus(status)
            }
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "spoofer",
                  let body = message.body as? [String: Any],
                  let reqId = body["id"] as? Int,
                  let action = body["action"] as? String else {
                return
            }
            let payload = body["payload"] as? [String: Any] ?? [:]

            do {
                let result = try handleAction(action: action, payload: payload)
                resolveJS(id: reqId, result: result, error: nil)
            } catch {
                resolveJS(id: reqId, result: nil, error: error.localizedDescription)
            }
        }

        private func handleAction(action: String, payload: [String: Any]) throws -> Any {
            switch action {
            case "status":
                return engine.statusDict()

            case "setLocation":
                guard let lat = payload["lat"] as? Double,
                      let lon = payload["lon"] as? Double else {
                    throw NSError(domain: "LocSpoofer", code: 10, userInfo: [NSLocalizedDescriptionKey: "Tọa độ không hợp lệ."])
                }
                let drift = payload["drift_meters"] as? Double ?? 0.0
                let interval = payload["drift_interval_s"] as? Double ?? 2.0
                let label = payload["label"] as? String ?? ""
                let note = payload["note"] as? String ?? ""
                engine.setLocation(lat: lat, lon: lon, driftMeters: drift, driftInterval: interval)
                _ = store.addHistory(lat: lat, lon: lon, label: label, note: note)
                return engine.statusDict()

            case "nudge":
                let dx = payload["dx_meters"] as? Double ?? 0.0
                let dy = payload["dy_meters"] as? Double ?? 0.0
                try engine.nudge(dxEastMeters: dx, dyNorthMeters: dy)
                return engine.statusDict()

            case "clearLocation":
                engine.clearLocation()
                return engine.statusDict()

            case "startRoute":
                let rawPts = payload["points"] as? [[String: Any]] ?? []
                let pts: [(lat: Double, lon: Double)] = rawPts.compactMap { pt in
                    guard let lat = pt["lat"] as? Double, let lon = pt["lon"] as? Double else { return nil }
                    return (lat, lon)
                }
                let speed = payload["speed_mps"] as? Double ?? 1.4
                let loop = payload["loop"] as? Bool ?? false
                let drift = payload["drift_meters"] as? Double ?? 0.0
                try engine.startRoute(points: pts, speedMps: speed, loop: loop, driftMeters: drift)
                return engine.statusDict()

            case "pauseRoute":
                let paused = payload["paused"] as? Bool ?? false
                engine.pauseRoute(paused: paused)
                return engine.statusDict()

            case "stopRoute":
                engine.stopRoute()
                return engine.statusDict()

            case "listFavorites":
                return ["favorites": store.listFavorites()]

            case "addFavorite":
                guard let name = payload["name"] as? String,
                      !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                      let lat = payload["lat"] as? Double,
                      let lon = payload["lon"] as? Double else {
                    throw NSError(domain: "LocSpoofer", code: 11, userInfo: [NSLocalizedDescriptionKey: "Thiếu tên hoặc tọa độ Favorite."])
                }
                let note = payload["note"] as? String ?? ""
                return ["favorite": store.addFavorite(name: name, lat: lat, lon: lon, note: note)]

            case "deleteFavorite":
                guard let id = payload["id"] as? Int else { return ["deleted": false] }
                return ["deleted": store.deleteFavorite(id: id)]

            case "listHistory":
                let limit = payload["limit"] as? Int ?? 30
                return ["history": store.listHistory(limit: limit)]

            case "updateHistoryNote":
                guard let id = payload["id"] as? Int else {
                    throw NSError(domain: "LocSpoofer", code: 12, userInfo: [NSLocalizedDescriptionKey: "Thiếu ID lịch sử."])
                }
                let note = payload["note"] as? String ?? ""
                guard let updated = store.updateHistoryNote(id: id, note: note) else {
                    throw NSError(domain: "LocSpoofer", code: 13, userInfo: [NSLocalizedDescriptionKey: "Không tìm thấy mục lịch sử."])
                }
                return ["item": updated]

            case "deleteHistory":
                guard let id = payload["id"] as? Int else { return ["deleted": false] }
                return ["deleted": store.deleteHistory(id: id)]

            default:
                throw NSError(domain: "LocSpoofer", code: 99, userInfo: [NSLocalizedDescriptionKey: "Unknown action: \(action)"])
            }
        }

        private func resolveJS(id: Int, result: Any?, error: String?) {
            let resultJson = encodeJSON(result) ?? "null"
            let errJson = error.flatMap { encodeJSON($0) } ?? "null"
            let script = "window.__nativeResolve && window.__nativeResolve(\(id), \(resultJson), \(errJson));"
            DispatchQueue.main.async { [weak self] in
                self?.webView?.evaluateJavaScript(script, completionHandler: nil)
            }
        }

        private func pushStatus(_ status: [String: Any]) {
            guard let statusJson = encodeJSON(status) else { return }
            let script = "window.__nativeStatus && window.__nativeStatus(\(statusJson));"
            DispatchQueue.main.async { [weak self] in
                self?.webView?.evaluateJavaScript(script, completionHandler: nil)
            }
        }

        private func encodeJSON(_ value: Any?) -> String? {
            guard let value = value else { return nil }
            if let str = value as? String {
                if let data = try? JSONEncoder().encode(str), let s = String(data: data, encoding: .utf8) {
                    return s
                }
                return nil
            }
            if JSONSerialization.isValidJSONObject(value),
               let data = try? JSONSerialization.data(withJSONObject: value, options: []),
               let s = String(data: data, encoding: .utf8) {
                return s
            }
            return nil
        }

        // MARK: - WKUIDelegate for JS alert/confirm/prompt
        private func topViewController() -> UIViewController? {
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            let keyWin = scenes.flatMap { $0.windows }.first { $0.isKeyWindow }
            var top = keyWin?.rootViewController
            while let presented = top?.presentedViewController {
                top = presented
            }
            return top
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptTextInputPanelWithPrompt prompt: String,
            defaultText: String?,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping (String?) -> Void
        ) {
            let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
            alert.addTextField { tf in
                tf.text = defaultText
            }
            alert.addAction(UIAlertAction(title: "Hủy", style: .cancel) { _ in
                completionHandler(nil)
            })
            alert.addAction(UIAlertAction(title: "Lưu", style: .default) { _ in
                completionHandler(alert.textFields?.first?.text)
            })
            topViewController()?.present(alert, animated: true) ?? completionHandler(nil)
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping () -> Void
        ) {
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in
                completionHandler()
            })
            topViewController()?.present(alert, animated: true) ?? completionHandler()
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptConfirmPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping (Bool) -> Void
        ) {
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Hủy", style: .cancel) { _ in
                completionHandler(false)
            })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in
                completionHandler(true)
            })
            topViewController()?.present(alert, animated: true) ?? completionHandler(false)
        }
    }
}
