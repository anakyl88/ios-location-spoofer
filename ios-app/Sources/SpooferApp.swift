import SwiftUI

@main
struct SpooferApp: App {
    var body: some Scene {
        WindowGroup {
            WebBridgeView()
                .ignoresSafeArea(.container, edges: .bottom)
                .background(Color(red: 11 / 255, green: 17 / 255, blue: 32 / 255).ignoresSafeArea())
                .preferredColorScheme(.dark)
        }
    }
}
