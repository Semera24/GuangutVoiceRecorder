// apptap - record the sound of one Mac app (for example the Claude desktop app) without the microphone.
// Uses Core Audio process taps (macOS 14.2 or newer). The server builds and runs it; you don't need to.
//
//   apptap list                     JSON list of apps that use sound right now
//   apptap record --match claude    record apps whose bundle id contains "claude"
//   apptap record --all             record all Mac sound
//
// record: status lines go to stderr as JSON, one per line ({"event":"waiting"|"ready"|"error"...}).
// Sound goes to stdout as raw 32-bit float, mono, little-endian, at the rate given in the "ready" line.
// Stops on SIGTERM / SIGINT or when stdout is closed.

import CoreAudio
import AudioToolbox
import Foundation

// ---------- small Core Audio helpers ----------

func addr(_ sel: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}

func readValue<T>(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector, _ initial: T) -> T? {
    var a = addr(sel)
    var value = initial
    var size = UInt32(MemoryLayout<T>.size)
    let st = AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &value)
    return st == noErr ? value : nil
}

func readString(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) -> String? {
    var a = addr(sel)
    var ref: Unmanaged<CFString>? = nil
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let st = AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &ref)
    guard st == noErr, let r = ref else { return nil }
    return r.takeRetainedValue() as String
}

func readIDList(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) -> [AudioObjectID] {
    var a = addr(sel)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(obj, &a, 0, nil, &size) == noErr, size > 0 else { return [] }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &ids) == noErr else { return [] }
    return ids
}

let systemObject = AudioObjectID(kAudioObjectSystemObject)

struct AudioProc {
    let id: AudioObjectID
    let pid: Int32
    let bundle: String
    let playing: Bool
}

func audioProcesses() -> [AudioProc] {
    readIDList(systemObject, kAudioHardwarePropertyProcessObjectList).map { id in
        AudioProc(
            id: id,
            pid: readValue(id, kAudioProcessPropertyPID, Int32(-1)) ?? -1,
            bundle: readString(id, kAudioProcessPropertyBundleID) ?? "",
            playing: (readValue(id, kAudioProcessPropertyIsRunningOutput, UInt32(0)) ?? 0) != 0
        )
    }
}

func jsonLine(_ obj: [String: Any]) -> String {
    guard let d = try? JSONSerialization.data(withJSONObject: obj), let s = String(data: d, encoding: .utf8) else { return "{}" }
    return s
}

func status(_ obj: [String: Any]) {
    FileHandle.standardError.write((jsonLine(obj) + "\n").data(using: .utf8)!)
}

func fail(_ message: String, _ code: OSStatus = 0) -> Never {
    status(["event": "error", "message": message, "code": Int(code)])
    exit(1)
}

// ---------- list ----------

let args = CommandLine.arguments
if args.count >= 2 && args[1] == "list" {
    let list = audioProcesses().map { ["pid": Int($0.pid), "bundle": $0.bundle, "playing": $0.playing] as [String: Any] }
    print(jsonLine(["apps": list]))
    exit(0)
}

guard args.count >= 2 && args[1] == "record" else {
    FileHandle.standardError.write("usage: apptap list | apptap record --match <text> | apptap record --all\n".data(using: .utf8)!)
    exit(2)
}

var match = "claude"
var recordAll = false
var i = 2
while i < args.count {
    if args[i] == "--all" { recordAll = true }
    else if args[i] == "--match" && i + 1 < args.count { match = args[i + 1].lowercased(); i += 1 }
    i += 1
}

// ---------- record ----------

signal(SIGPIPE, SIG_IGN)

func matching() -> [AudioProc] {
    let me = getpid()
    return audioProcesses().filter { $0.pid != me && $0.bundle.lowercased().contains(match) }
}

var tapID = AudioObjectID(kAudioObjectUnknown)
var aggID = AudioObjectID(kAudioObjectUnknown)
var procID: AudioDeviceIOProcID? = nil
var tappedIDs: [AudioObjectID] = []
var stopping = false

func cleanup() {
    if aggID != kAudioObjectUnknown {
        if let p = procID {
            AudioDeviceStop(aggID, p)
            AudioDeviceDestroyIOProcID(aggID, p)
        }
        AudioHardwareDestroyAggregateDevice(aggID)
        aggID = AudioObjectID(kAudioObjectUnknown)
    }
    if tapID != kAudioObjectUnknown {
        AudioHardwareDestroyProcessTap(tapID)
        tapID = AudioObjectID(kAudioObjectUnknown)
    }
}

func stopAndExit(_ code: Int32) -> Never {
    stopping = true
    cleanup()
    exit(code)
}

func makeDescription(_ ids: [AudioObjectID]) -> CATapDescription {
    let nums = ids.map { NSNumber(value: $0) }
    let d = recordAll ? CATapDescription(stereoGlobalTapButExcludeProcesses: []) : CATapDescription(stereoMixdownOfProcesses: nums)
    d.name = "Weraje recorder tap"
    d.isPrivate = true
    d.muteBehavior = CATapMuteBehavior.unmuted
    return d
}

var tapUUID = UUID()

func startTap(_ procs: [AudioProc]) {
    tappedIDs = procs.map { $0.id }
    let desc = makeDescription(tappedIDs)
    tapUUID = desc.uuid
    var st = AudioHardwareCreateProcessTap(desc, &tapID)
    if st != noErr { fail("Could not create the sound tap. This needs macOS 14.2 or newer.", st) }

    // Tap format (normally 32-bit float, stereo, the output device's rate).
    var fmtAddr = addr(kAudioTapPropertyFormat)
    var asbd = AudioStreamBasicDescription()
    var fmtSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    st = AudioObjectGetPropertyData(tapID, &fmtAddr, 0, nil, &fmtSize, &asbd)
    if st != noErr { fail("Could not read the tap's sound format.", st) }
    let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0 && asbd.mBitsPerChannel == 32
    if !isFloat { fail("Unexpected tap format (not 32-bit float).") }

    // Aggregate device = default output device + our tap. Reading its input gives the tapped sound.
    guard let outID = readValue(systemObject, kAudioHardwarePropertyDefaultSystemOutputDevice, AudioDeviceID(0)), outID != 0,
          let outUID = readString(outID, kAudioDevicePropertyDeviceUID) else { fail("No sound output device found.") }
    let aggDesc: [String: Any] = [
        kAudioAggregateDeviceNameKey: "Weraje recorder",
        kAudioAggregateDeviceUIDKey: UUID().uuidString,
        kAudioAggregateDeviceMainSubDeviceKey: outUID,
        kAudioAggregateDeviceIsPrivateKey: true,
        kAudioAggregateDeviceIsStackedKey: false,
        kAudioAggregateDeviceTapAutoStartKey: true,
        kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outUID]],
        kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: tapUUID.uuidString]],
    ]
    st = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &aggID)
    if st != noErr { fail("Could not create the recording device.", st) }

    let queue = DispatchQueue(label: "weraje.apptap.io")
    var mono = [Float](repeating: 0, count: 8192)
    st = AudioDeviceCreateIOProcIDWithBlock(&procID, aggID, queue) { _, inInputData, _, _, _ in
        if stopping { return }
        let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
        guard list.count > 0 else { return }
        // Work out frames: interleaved = 1 buffer with N channels; otherwise 1 buffer per channel.
        let first = list[0]
        let ch0 = max(1, Int(first.mNumberChannels))
        let frames = Int(first.mDataByteSize) / (4 * ch0)
        if frames <= 0 { return }
        if mono.count < frames { mono = [Float](repeating: 0, count: frames) }
        for f in 0..<frames { mono[f] = 0 }
        var channels = 0
        for buf in list {
            guard let data = buf.mData else { continue }
            let nch = max(1, Int(buf.mNumberChannels))
            let p = data.assumingMemoryBound(to: Float.self)
            let n = min(frames, Int(buf.mDataByteSize) / (4 * nch))
            for f in 0..<n {
                var s: Float = 0
                for c in 0..<nch { s += p[f * nch + c] }
                mono[f] += s
            }
            channels += nch
        }
        let scale = 1 / Float(max(1, channels))
        for f in 0..<frames { mono[f] *= scale }
        let ok = mono.withUnsafeBytes { raw -> Bool in
            var off = 0
            let total = frames * 4
            while off < total {
                let w = write(1, raw.baseAddress! + off, total - off)
                if w <= 0 { return false }
                off += w
            }
            return true
        }
        if !ok { DispatchQueue.main.async { stopAndExit(0) } }
    }
    if st != noErr { fail("Could not start reading the sound.", st) }
    st = AudioDeviceStart(aggID, procID)
    if st != noErr { fail("Could not start the recording device.", st) }

    status([
        "event": "ready",
        "rate": Int(asbd.mSampleRate),
        "apps": procs.map { $0.bundle },
        "all": recordAll,
    ])
}

/// Add app processes that appeared after the tap started (Claude may open a new sound helper later).
func refreshTap() {
    if recordAll || tapID == kAudioObjectUnknown { return }
    let now = matching()
    let ids = now.map { $0.id }
    if Set(ids).isSubset(of: Set(tappedIDs)) { return }
    let merged = Array(Set(tappedIDs).union(ids))
    var desc = makeDescription(merged)
    desc.uuid = tapUUID
    var a = addr(kAudioTapPropertyDescription)
    let st = AudioObjectSetPropertyData(tapID, &a, 0, nil, UInt32(MemoryLayout<CATapDescription>.size), &desc)
    if st == noErr {
        tappedIDs = merged
        status(["event": "apps", "apps": now.map { $0.bundle }])
    }
}

// Stop cleanly on signals.
signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigTerm.setEventHandler { stopAndExit(0) }
sigTerm.resume()
let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigInt.setEventHandler { stopAndExit(0) }
sigInt.resume()

// Start now, or wait until the app has opened its sound (an app shows up only after it has used sound).
if recordAll {
    startTap([])
} else {
    let found = matching()
    if !found.isEmpty {
        startTap(found)
    } else {
        status(["event": "waiting", "match": match])
    }
}

let timer = DispatchSource.makeTimerSource(queue: .main)
timer.schedule(deadline: .now() + 0.5, repeating: 0.5)
timer.setEventHandler {
    if tapID == kAudioObjectUnknown {
        let found = matching()
        if !found.isEmpty { startTap(found) }
    } else {
        refreshTap()
    }
}
timer.resume()

dispatchMain()
