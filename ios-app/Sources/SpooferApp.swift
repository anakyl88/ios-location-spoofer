import SwiftUI

@main
struct SpooferApp: App {
    var body: some Scene {
        WindowGroup {
            WebBridgeView()
                .ignoresSafeArea()
                .background(Color(red: 242 / 255, green: 244 / 255, blue: 248 / 255).ignoresSafeArea())
                .preferredColorScheme(.light)
        }
    }
}
