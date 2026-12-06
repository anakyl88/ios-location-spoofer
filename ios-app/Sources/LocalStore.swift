import Foundation

struct FavoriteEntry: Codable {
    let id: Int
    var name: String
    let lat: Double
    let lon: Double
    var note: String
    let created_at: String

    func toDict() -> [String: Any] {
        [
            "id": id,
            "name": name,
            "lat": lat,
            "lon": lon,
            "note": note,
            "created_at": created_at,
        ]
    }
}

struct HistoryEntry: Codable {
    let id: Int
    let lat: Double
    let lon: Double
    var label: String
    var note: String
    let created_at: String

    func toDict() -> [String: Any] {
        [
            "id": id,
            "lat": lat,
            "lon": lon,
            "label": label,
            "note": note,
            "created_at": created_at,
        ]
    }
}

struct RoutePoint: Codable {
    let lat: Double
    let lon: Double

    func toDict() -> [String: Any] {
        ["lat": lat, "lon": lon]
    }
}

struct SavedRouteEntry: Codable {
    let id: Int
    var name: String
    var points: [RoutePoint]
    var execution_style: String
    var loop: Bool
    var loop_mode: String
    var stop_after_arrival_sec: Double
    var speed_mode: String
    var speed_kmh: Double
    let created_at: String

    func toDict() -> [String: Any] {
        [
            "id": id,
            "name": name,
            "points": points.map { $0.toDict() },
            "execution_style": execution_style,
            "loop": loop,
            "loop_mode": loop_mode,
            "stop_after_arrival_sec": stop_after_arrival_sec,
            "speed_mode": speed_mode,
            "speed_kmh": speed_kmh,
            "created_at": created_at,
        ]
    }
}

private struct StorePayload: Codable {
    var nextFavId: Int = 1
    var nextHistId: Int = 1
    var nextRouteId: Int = 1
    var favorites: [FavoriteEntry] = []
    var history: [HistoryEntry] = []
    var routes: [SavedRouteEntry] = []

    enum CodingKeys: String, CodingKey {
        case nextFavId
        case nextHistId
        case nextRouteId
        case favorites
        case history
        case routes
    }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.nextFavId = try c.decodeIfPresent(Int.self, forKey: .nextFavId) ?? 1
        self.nextHistId = try c.decodeIfPresent(Int.self, forKey: .nextHistId) ?? 1
        self.nextRouteId = try c.decodeIfPresent(Int.self, forKey: .nextRouteId) ?? 1
        self.favorites = try c.decodeIfPresent([FavoriteEntry].self, forKey: .favorites) ?? []
        self.history = try c.decodeIfPresent([HistoryEntry].self, forKey: .history) ?? []
        self.routes = try c.decodeIfPresent([SavedRouteEntry].self, forKey: .routes) ?? []
    }
}

final class LocalStore {
    private let fileURL: URL
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()
    private let iso = ISO8601DateFormatter()
    private var data: StorePayload

    init() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        self.fileURL = docs.appendingPathComponent("spoofer_store.json")
        if let raw = try? Data(contentsOf: fileURL),
           let decoded = try? decoder.decode(StorePayload.self, from: raw) {
            self.data = decoded
        } else {
            self.data = StorePayload()
        }
    }

    private func save() {
        if let encoded = try? encoder.encode(data) {
            try? encoded.write(to: fileURL, options: .atomic)
        }
    }

    // MARK: - Favorites
    func listFavorites() -> [[String: Any]] {
        data.favorites.sorted { $0.id > $1.id }.map { $0.toDict() }
    }

    func addFavorite(name: String, lat: Double, lon: Double, note: String = "") -> [String: Any] {
        let item = FavoriteEntry(
            id: data.nextFavId,
            name: name.trimmingCharacters(in: .whitespacesAndNewlines),
            lat: lat,
            lon: lon,
            note: note.trimmingCharacters(in: .whitespacesAndNewlines),
            created_at: iso.string(from: Date())
        )
        data.nextFavId += 1
        data.favorites.append(item)
        if data.favorites.count > 200 {
            data.favorites = Array(data.favorites.suffix(200))
        }
        save()
        return item.toDict()
    }

    func updateFavorite(id: Int, name: String, note: String) -> [String: Any]? {
        guard let idx = data.favorites.firstIndex(where: { $0.id == id }) else {
            return nil
        }
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanName.isEmpty {
            data.favorites[idx].name = cleanName
        }
        data.favorites[idx].note = note.trimmingCharacters(in: .whitespacesAndNewlines)
        save()
        return data.favorites[idx].toDict()
    }

    func deleteFavorite(id: Int) -> Bool {
        let before = data.favorites.count
        data.favorites.removeAll { $0.id == id }
        if data.favorites.count != before {
            save()
            return true
        }
        return false
    }

    // MARK: - History
    func listHistory(limit: Int = 50) -> [[String: Any]] {
        let safeLimit = max(1, min(200, limit))
        return data.history
            .sorted { $0.id > $1.id }
            .prefix(safeLimit)
            .map { $0.toDict() }
    }

    func addHistory(lat: Double, lon: Double, label: String = "", note: String = "") -> [String: Any] {
        let item = HistoryEntry(
            id: data.nextHistId,
            lat: lat,
            lon: lon,
            label: label.trimmingCharacters(in: .whitespacesAndNewlines),
            note: note.trimmingCharacters(in: .whitespacesAndNewlines),
            created_at: iso.string(from: Date())
        )
        data.nextHistId += 1
        data.history.append(item)
        if data.history.count > 200 {
            data.history = Array(data.history.suffix(200))
        }
        save()
        return item.toDict()
    }

    func updateHistoryNote(id: Int, note: String) -> [String: Any]? {
        guard let idx = data.history.firstIndex(where: { $0.id == id }) else {
            return nil
        }
        data.history[idx].note = note.trimmingCharacters(in: .whitespacesAndNewlines)
        save()
        return data.history[idx].toDict()
    }

    func deleteHistory(id: Int) -> Bool {
        let before = data.history.count
        data.history.removeAll { $0.id == id }
        if data.history.count != before {
            save()
            return true
        }
        return false
    }

    // MARK: - Saved Routes
    func listRoutes() -> [[String: Any]] {
        data.routes.sorted { $0.id > $1.id }.map { $0.toDict() }
    }

    func saveRoute(
        id: Int?,
        name: String,
        points: [RoutePoint],
        executionStyle: String,
        loop: Bool,
        loopMode: String,
        stopAfterArrivalSec: Double,
        speedMode: String,
        speedKmh: Double
    ) -> [String: Any] {
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let finalName = cleanName.isEmpty ? "Lộ trình mới" : cleanName
        let cleanStyle = (executionStyle == "orbit_each_point") ? "orbit_each_point" : "point_to_point"
        let cleanLoopMode = (loopMode == "jump") ? "jump" : "continuous"
        let cleanSpeedMode = (speedMode == "breathing") ? "breathing" : "constant"
        let safeDwell = max(0.0, min(600.0, stopAfterArrivalSec))
        let safeSpeedKmh = max(0.5, min(720.0, speedKmh))

        if let existingId = id, let idx = data.routes.firstIndex(where: { $0.id == existingId }) {
            data.routes[idx].name = finalName
            data.routes[idx].points = points
            data.routes[idx].execution_style = cleanStyle
            data.routes[idx].loop = loop
            data.routes[idx].loop_mode = cleanLoopMode
            data.routes[idx].stop_after_arrival_sec = safeDwell
            data.routes[idx].speed_mode = cleanSpeedMode
            data.routes[idx].speed_kmh = safeSpeedKmh
            save()
            return data.routes[idx].toDict()
        }

        let item = SavedRouteEntry(
            id: data.nextRouteId,
            name: finalName,
            points: points,
            execution_style: cleanStyle,
            loop: loop,
            loop_mode: cleanLoopMode,
            stop_after_arrival_sec: safeDwell,
            speed_mode: cleanSpeedMode,
            speed_kmh: safeSpeedKmh,
            created_at: iso.string(from: Date())
        )
        data.nextRouteId += 1
        data.routes.append(item)
        if data.routes.count > 50 {
            data.routes = Array(data.routes.suffix(50))
        }
        save()
        return item.toDict()
    }

    func deleteRoute(id: Int) -> Bool {
        let before = data.routes.count
        data.routes.removeAll { $0.id == id }
        if data.routes.count != before {
            save()
            return true
        }
        return false
    }
}
