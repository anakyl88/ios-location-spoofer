import CoreLocation
import Foundation

final class LocationSimEngine {
    private let simManager = CLSimulationManager()
    private let earthRadiusM = 6_371_000.0
    private let routeTickSeconds = 0.5
    private let orbitRadiusMeters = 12.0
    private let orbitTicksPerPoint = 12

    private var active = false
    private var currentCoord: (lat: Double, lon: Double)?
    private var anchorCoord: (lat: Double, lon: Double)?
    private var driftMeters: Double = 0.0
    private var driftIntervalSeconds: Double = 2.0

    private var driftTimer: Timer?
    private var routeTimer: Timer?
    private var routeName: String = "Route"
    private var routePoints: [(lat: Double, lon: Double)] = []
    private var routeSegIndex: Int = 0
    private var routeStep: Double = 0.0
    private var routeSegSteps: Double = 1.0
    private var routeSpeedMps: Double = 1.4
    private var routeLoop: Bool = false
    private var routePaused: Bool = false
    private var routeActive: Bool = false

    private var routeExecutionStyle: String = "point_to_point"
    private var routeLoopMode: String = "continuous"
    private var routeStopAfterArrivalSec: Double = 0.0
    private var routeSpeedMode: String = "constant"

    private var dwellRemainingTicks: Int = 0
    private var orbitTick: Int = 0
    private var routeTickCount: Int = 0
    private var returningToStart: Bool = false

    var onStatusChange: (([String: Any]) -> Void)?

    func setLocation(lat: Double, lon: Double, driftMeters: Double = 0.0, driftInterval: Double = 2.0) {
        stopTimers()
        routeActive = false
        routePaused = false
        returningToStart = false
        dwellRemainingTicks = 0
        orbitTick = 0

        let safeDrift = max(0.0, min(50.0, driftMeters))
        let safeInterval = max(0.5, min(60.0, driftInterval))

        pushCoordinate(lat: lat, lon: lon)
        active = true
        anchorCoord = (lat, lon)
        self.driftMeters = safeDrift
        self.driftIntervalSeconds = safeInterval

        if safeDrift > 0.0 {
            let timer = Timer.scheduledTimer(withTimeInterval: safeInterval, repeats: true) { [weak self] _ in
                guard let self = self, let anchor = self.anchorCoord, self.active else { return }
                let drifted = self.applyRandomDrift(lat: anchor.lat, lon: anchor.lon, radiusMeters: self.driftMeters)
                self.pushCoordinate(lat: drifted.lat, lon: drifted.lon)
                self.onStatusChange?(self.statusDict())
            }
            RunLoop.main.add(timer, forMode: .common)
            driftTimer = timer
        }
        onStatusChange?(statusDict())
    }

    func nudge(dxEastMeters: Double, dyNorthMeters: Double) throws {
        guard let base = anchorCoord ?? currentCoord else {
            throw NSError(domain: "LocSpoofer", code: 1, userInfo: [NSLocalizedDescriptionKey: "Chưa có tọa độ hiện tại để dịch chuyển. Hãy Đặt vị trí trước."])
        }
        let next = offsetLatLon(lat: base.lat, lon: base.lon, dxEastM: dxEastMeters, dyNorthM: dyNorthMeters)
        setLocation(lat: next.lat, lon: next.lon, driftMeters: driftMeters, driftInterval: driftIntervalSeconds)
    }

    func startRoute(
        points: [(lat: Double, lon: Double)],
        speedMps: Double,
        loop: Bool,
        driftMeters: Double,
        name: String = "Route",
        executionStyle: String = "point_to_point",
        loopMode: String = "continuous",
        stopAfterArrivalSec: Double = 0.0,
        speedMode: String = "constant"
    ) throws {
        guard points.count >= 2 else {
            throw NSError(domain: "LocSpoofer", code: 2, userInfo: [NSLocalizedDescriptionKey: "Lộ trình cần ít nhất 2 điểm."])
        }
        stopTimers()
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        self.routeName = cleanName.isEmpty ? "Lộ trình" : cleanName
        self.routePoints = points
        self.routeSpeedMps = max(0.2, min(200.0, speedMps))
        self.routeLoop = loop
        self.driftMeters = max(0.0, min(20.0, driftMeters))
        self.routeExecutionStyle = (executionStyle == "orbit_each_point") ? "orbit_each_point" : "point_to_point"
        self.routeLoopMode = (loopMode == "jump") ? "jump" : "continuous"
        self.routeStopAfterArrivalSec = max(0.0, min(600.0, stopAfterArrivalSec))
        self.routeSpeedMode = (speedMode == "breathing") ? "breathing" : "constant"

        self.routePaused = false
        self.routeActive = true
        self.returningToStart = false
        self.dwellRemainingTicks = 0
        self.orbitTick = 0
        self.routeTickCount = 0
        self.routeSegIndex = 0
        self.routeStep = 0.0
        self.routeSegSteps = Double(computeSegmentSteps(points[0], points[1], speedMps: self.routeSpeedMps))

        active = true
        anchorCoord = points[0]
        pushCoordinate(lat: points[0].lat, lon: points[0].lon)

        let timer = Timer.scheduledTimer(withTimeInterval: routeTickSeconds, repeats: true) { [weak self] _ in
            self?.tickRoute()
        }
        RunLoop.main.add(timer, forMode: .common)
        routeTimer = timer
        onStatusChange?(statusDict())
    }

    func pauseRoute(paused: Bool) {
        guard routeActive else { return }
        routePaused = paused
        onStatusChange?(statusDict())
    }

    func stopRoute() {
        routeTimer?.invalidate()
        routeTimer = nil
        routeActive = false
        routePaused = false
        returningToStart = false
        dwellRemainingTicks = 0
        orbitTick = 0
        onStatusChange?(statusDict())
    }

    func clearLocation() {
        stopTimers()
        routeActive = false
        routePaused = false
        returningToStart = false
        dwellRemainingTicks = 0
        orbitTick = 0
        active = false
        currentCoord = nil
        anchorCoord = nil
        driftMeters = 0.0

        simManager.stopLocationSimulation()
        simManager.clearSimulatedLocations()
        simManager.flush()
        postTimezoneNotification()
        onStatusChange?(statusDict())
    }

    func statusDict() -> [String: Any] {
        let totalCount = max(1, routePoints.count)
        let segDenom = max(1, routePoints.count - 1)
        let segFrac = min(1.0, routeStep / max(1.0, routeSegSteps))
        let rawProgress: Double
        if !routeActive {
            rawProgress = 0.0
        } else if returningToStart {
            rawProgress = 1.0
        } else {
            rawProgress = min(1.0, (Double(routeSegIndex) + segFrac) / Double(segDenom))
        }
        let waypointOneBased = min(totalCount, routeSegIndex + 1)

        var dict: [String: Any] = [
            "connected": true,
            "active": active,
            "engine": "CLSimulationManager (TrollStore)",
            "drift": [
                "enabled": driftMeters > 0.0,
                "meters": driftMeters,
                "interval_s": driftIntervalSeconds,
            ],
            "route": [
                "active": routeActive,
                "paused": routePaused,
                "name": routeName,
                "index": routeSegIndex,
                "waypoint_index": waypointOneBased,
                "total": routePoints.count,
                "progress": rawProgress,
                "speed_mps": routeSpeedMps,
                "speed_kmh": routeSpeedMps * 3.6,
                "loop": routeLoop,
                "execution_style": routeExecutionStyle,
                "loop_mode": routeLoopMode,
                "stop_after_arrival_sec": routeStopAfterArrivalSec,
                "speed_mode": routeSpeedMode,
            ],
        ]
        if let cur = currentCoord {
            dict["current"] = ["lat": cur.lat, "lon": cur.lon]
        } else {
            dict["current"] = NSNull()
        }
        if let anc = anchorCoord {
            dict["anchor"] = ["lat": anc.lat, "lon": anc.lon]
        } else {
            dict["anchor"] = NSNull()
        }
        return dict
    }

    private func pushCoordinate(lat: Double, lon: Double) {
        let loc = CLLocation(latitude: lat, longitude: lon)
        simManager.stopLocationSimulation()
        simManager.clearSimulatedLocations()
        simManager.appendSimulatedLocation(loc)
        simManager.flush()
        simManager.startLocationSimulation()
        postTimezoneNotification()
        currentCoord = (lat, lon)
    }

    private func postTimezoneNotification() {
        CFNotificationCenterPostNotificationWithOptions(
            CFNotificationCenterGetDarwinNotifyCenter(),
            .init("AutomaticTimeZoneUpdateNeeded" as CFString),
            nil,
            nil,
            kCFNotificationDeliverImmediately
        )
    }

    private func stopTimers() {
        driftTimer?.invalidate()
        driftTimer = nil
        routeTimer?.invalidate()
        routeTimer = nil
    }

    private func tickRoute() {
        guard routeActive, !routePaused, routePoints.count >= 2 else { return }
        routeTickCount += 1

        // 1. Hold at arrived waypoint if stopAfterArrivalSec > 0
        if dwellRemainingTicks > 0 {
            dwellRemainingTicks -= 1
            if let anchor = anchorCoord {
                let d = driftMeters > 0.0
                    ? applyRandomDrift(lat: anchor.lat, lon: anchor.lon, radiusMeters: min(driftMeters, 1.5))
                    : anchor
                pushCoordinate(lat: d.lat, lon: d.lon)
            }
            onStatusChange?(statusDict())
            return
        }

        // 2. Orbit around current waypoint if executionStyle == orbit_each_point
        if orbitTick > 0 {
            let centerIndex = min(routePoints.count - 1, routeSegIndex)
            let center = routePoints[centerIndex]
            let angle = (2.0 * .pi) * Double(orbitTicksPerPoint - orbitTick) / Double(orbitTicksPerPoint)
            let orbited = offsetLatLon(
                lat: center.lat,
                lon: center.lon,
                dxEastM: orbitRadiusMeters * cos(angle),
                dyNorthM: orbitRadiusMeters * sin(angle)
            )
            orbitTick -= 1
            anchorCoord = orbited
            pushCoordinate(lat: orbited.lat, lon: orbited.lon)
            onStatusChange?(statusDict())
            return
        }

        // 3. Determine segment endpoints (forward segment or continuous return to start)
        let p1: (lat: Double, lon: Double)
        let p2: (lat: Double, lon: Double)
        if returningToStart {
            p1 = routePoints[routePoints.count - 1]
            p2 = routePoints[0]
        } else {
            if routeSegIndex >= routePoints.count - 1 {
                handleEndOfRoute()
                return
            }
            p1 = routePoints[routeSegIndex]
            p2 = routePoints[routeSegIndex + 1]
        }

        // 4. Advance step (constant vs breathing modulation)
        let stepDelta: Double
        if routeSpeedMode == "breathing" {
            let wave = 1.0 + 0.18 * sin(Double(routeTickCount) * 0.45) + Double.random(in: -0.04...0.04)
            stepDelta = max(0.35, wave)
        } else {
            stepDelta = 1.0
        }
        routeStep += stepDelta

        let frac = min(1.0, routeStep / max(1.0, routeSegSteps))
        var nextLat = p1.lat + (p2.lat - p1.lat) * frac
        var nextLon = p1.lon + (p2.lon - p1.lon) * frac
        if driftMeters > 0.0 {
            let d = applyRandomDrift(lat: nextLat, lon: nextLon, radiusMeters: min(driftMeters, 1.5))
            nextLat = d.lat
            nextLon = d.lon
        }
        anchorCoord = (nextLat, nextLon)
        pushCoordinate(lat: nextLat, lon: nextLon)

        if routeStep >= routeSegSteps {
            if returningToStart {
                returningToStart = false
                routeSegIndex = 0
                routeStep = 0.0
                routeSegSteps = Double(computeSegmentSteps(routePoints[0], routePoints[1], speedMps: routeSpeedMps))
                triggerArrivalActionsIfNeeded()
            } else {
                routeSegIndex += 1
                routeStep = 0.0
                if routeSegIndex < routePoints.count - 1 {
                    routeSegSteps = Double(computeSegmentSteps(routePoints[routeSegIndex], routePoints[routeSegIndex + 1], speedMps: routeSpeedMps))
                    triggerArrivalActionsIfNeeded()
                } else {
                    handleEndOfRoute()
                    return
                }
            }
        }
        onStatusChange?(statusDict())
    }

    private func triggerArrivalActionsIfNeeded() {
        if routeExecutionStyle == "orbit_each_point" {
            orbitTick = orbitTicksPerPoint
        }
        if routeStopAfterArrivalSec > 0.0 {
            dwellRemainingTicks = max(1, Int(round(routeStopAfterArrivalSec / routeTickSeconds)))
        }
    }

    private func handleEndOfRoute() {
        if routeLoop {
            if routeLoopMode == "jump" {
                routeSegIndex = 0
                routeStep = 0.0
                routeSegSteps = Double(computeSegmentSteps(routePoints[0], routePoints[1], speedMps: routeSpeedMps))
                anchorCoord = routePoints[0]
                pushCoordinate(lat: routePoints[0].lat, lon: routePoints[0].lon)
                triggerArrivalActionsIfNeeded()
            } else {
                returningToStart = true
                routeStep = 0.0
                routeSegSteps = Double(computeSegmentSteps(routePoints[routePoints.count - 1], routePoints[0], speedMps: routeSpeedMps))
                triggerArrivalActionsIfNeeded()
            }
            onStatusChange?(statusDict())
        } else {
            stopRoute()
        }
    }

    private func computeSegmentSteps(_ a: (lat: Double, lon: Double), _ b: (lat: Double, lon: Double), speedMps: Double) -> Int {
        let dist = haversineMeters(a.lat, a.lon, b.lat, b.lon)
        if dist <= 0.05 { return 1 }
        return max(1, Int((dist / speedMps) / routeTickSeconds))
    }

    private func haversineMeters(_ lat1: Double, _ lon1: Double, _ lat2: Double, _ lon2: Double) -> Double {
        let p1 = lat1 * .pi / 180.0
        let p2 = lat2 * .pi / 180.0
        let dp = (lat2 - lat1) * .pi / 180.0
        let dl = (lon2 - lon1) * .pi / 180.0
        let s = sin(dp / 2.0) * sin(dp / 2.0) + cos(p1) * cos(p2) * sin(dl / 2.0) * sin(dl / 2.0)
        return 2.0 * earthRadiusM * asin(min(1.0, sqrt(s)))
    }

    private func offsetLatLon(lat: Double, lon: Double, dxEastM: Double, dyNorthM: Double) -> (lat: Double, lon: Double) {
        let dLat = (dyNorthM / earthRadiusM) * (180.0 / .pi)
        let cosLat = max(0.01, cos(lat * .pi / 180.0))
        let dLon = (dxEastM / (earthRadiusM * cosLat)) * (180.0 / .pi)
        let newLat = max(-90.0, min(90.0, lat + dLat))
        var newLon = (lon + dLon + 180.0).truncatingRemainder(dividingBy: 360.0)
        if newLon < 0 { newLon += 360.0 }
        newLon -= 180.0
        return (newLat, newLon)
    }

    private func applyRandomDrift(lat: Double, lon: Double, radiusMeters: Double) -> (lat: Double, lon: Double) {
        let r = max(0.0, radiusMeters)
        if r == 0.0 { return (lat, lon) }
        let angle = Double.random(in: 0..<(2.0 * .pi))
        let dist = r * sqrt(Double.random(in: 0.0...1.0))
        return offsetLatLon(lat: lat, lon: lon, dxEastM: dist * cos(angle), dyNorthM: dist * sin(angle))
    }
}
