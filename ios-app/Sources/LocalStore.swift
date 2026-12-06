import Foundation

struct FavoriteEntry: Codable {
    let id: Int
    let name: String
    let lat: Double
    let lon: Double
    let note: String
    let created_at: String
}

struct HistoryEntry: Codable {
    let id: Int
    let lat: Double
    let lon: Double
    var label: String
    var note: String
    let created_at: String
}

private struct StorePayload: Codable {
    var nextFavId: Int = 1
    var nextHistId: Int = 1
    var favorites: [FavoriteEntry] = []
    var history: [HistoryEntry] = []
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

    func listFavorites() -> [[String: Any]] {
        data.favorites.sorted { $0.id > $1.id }.map {
            [
                "id": $0.id,
                "name": $0.name,
                "lat": $0.lat,
                "lon": $0.lon,
                "note": $0.note,
                "created_at": $0.created_at,
            ]
        }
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
        save()
        return [
            "id": item.id,
            "name": item.name,
            "lat": item.lat,
            "lon": item.lon,
            "note": item.note,
            "created_at": item.created_at,
        ]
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

    func listHistory(limit: Int = 30) -> [[String: Any]] {
        let safeLimit = max(1, min(200, limit))
        return data.history
            .sorted { $0.id > $1.id }
            .prefix(safeLimit)
            .map {
                [
                    "id": $0.id,
                    "lat": $0.lat,
                    "lon": $0.lon,
                    "label": $0.label,
                    "note": $0.note,
                    "created_at": $0.created_at,
                ]
            }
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
        return [
            "id": item.id,
            "lat": item.lat,
            "lon": item.lon,
            "label": item.label,
            "note": item.note,
            "created_at": item.created_at,
        ]
    }

    func updateHistoryNote(id: Int, note: String) -> [String: Any]? {
        guard let idx = data.history.firstIndex(where: { $0.id == id }) else {
            return nil
        }
        data.history[idx].note = note.trimmingCharacters(in: .whitespacesAndNewlines)
        save()
        let item = data.history[idx]
        return [
            "id": item.id,
            "lat": item.lat,
            "lon": item.lon,
            "label": item.label,
            "note": item.note,
            "created_at": item.created_at,
        ]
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
}
