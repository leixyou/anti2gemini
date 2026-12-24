import Cocoa
import ApplicationServices
import Foundation

// MARK: - Constants & JSON Helpers

let kGeminiBundleID = "com.google.GeminiMacOS"
let kProcessEUID = geteuid()
let kLockPath = "/tmp/anti2gemini-\(kProcessEUID).lock"
let kModelCachePath = "/tmp/anti2gemini-models-\(kProcessEUID).json"
let kModelCacheTTL: TimeInterval = 24 * 3600

struct BridgeError: Error, LocalizedError {
    let code: String
    let message: String
    let details: [String: Any]?

    init(_ code: String, _ message: String, details: [String: Any]? = nil) {
        self.code = code
        self.message = message
        self.details = details
    }

    var errorDescription: String? { message }
}

func emitJSON(_ dict: [String: Any], exitCode: Int32 = 0) -> Never {
    do {
        let data = try JSONSerialization.data(withJSONObject: dict, options: [.prettyPrinted, .sortedKeys])
        if let str = String(data: data, encoding: .utf8) {
            print(str)
        }
    } catch {
        print("{\"ok\":false,\"error\":\"serialization_failed\",\"message\":\"\(error.localizedDescription)\"}")
        exit(1)
    }
    exit(exitCode)
}

func emitError(_ err: BridgeError) -> Never {
    var payload: [String: Any] = [
        "ok": false,
        "error": err.code,
        "message": err.message,
    ]
    if let details = err.details {
        payload["details"] = details
    }
    emitJSON(payload, exitCode: 1)
}

// MARK: - Exclusive File Lock

final class FileLock {
    private var fd: Int32 = -1

    func acquire() throws {
        if fd >= 0 { return }
        fd = open(kLockPath, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
        if fd < 0 {
            let errCode = errno
            let errText = String(cString: strerror(errCode))
            let hint = (errCode == EACCES || errCode == EPERM || errCode == ELOOP)
                ? " Check ownership/type of \(kLockPath) and avoid running gemini-ax with sudo."
                : ""
            throw BridgeError("lock_failed", "Failed to open lock file at \(kLockPath): \(errText) (errno \(errCode)).\(hint)")
        }
        var st = stat()
        guard fstat(fd, &st) == 0 else {
            let errCode = errno
            let errText = String(cString: strerror(errCode))
            close(fd)
            fd = -1
            throw BridgeError("lock_failed", "Failed to stat lock file at \(kLockPath): \(errText) (errno \(errCode)).")
        }
        if (st.st_mode & S_IFMT) != S_IFREG || st.st_uid != kProcessEUID {
            close(fd)
            fd = -1
            throw BridgeError("lock_failed", "Unsafe lock file at \(kLockPath) (expected regular file owned by uid \(kProcessEUID)). Remove it and re-run without sudo.")
        }
        if flock(fd, LOCK_EX) != 0 {
            let errCode = errno
            let errText = String(cString: strerror(errCode))
            close(fd)
            fd = -1
            throw BridgeError("lock_failed", "Failed to acquire lock at \(kLockPath): \(errText) (errno \(errCode)).")
        }
    }

    func release() {
        if fd >= 0 {
            flock(fd, LOCK_UN)
            close(fd)
            fd = -1
        }
    }

    func withLock<T>(_ body: () throws -> T) throws -> T {
        try acquire()
        defer { release() }
        return try body()
    }

    deinit {
        release()
    }
}

// MARK: - Full Multi-Type Clipboard Snapshot

struct ClipboardSnapshot {
    let items: [[NSPasteboard.PasteboardType: Data]]

    static func capture() -> ClipboardSnapshot {
        let pb = NSPasteboard.general
        var captured: [[NSPasteboard.PasteboardType: Data]] = []
        for item in (pb.pasteboardItems ?? []) {
            var map: [NSPasteboard.PasteboardType: Data] = [:]
            for type in item.types {
                if let data = item.data(forType: type) {
                    map[type] = data
                }
            }
            if !map.isEmpty {
                captured.append(map)
            }
        }
        return ClipboardSnapshot(items: captured)
    }

    func restore() {
        let pb = NSPasteboard.general
        pb.clearContents()
        guard !items.isEmpty else { return }
        var pbItems: [NSPasteboardItem] = []
        for map in items {
            let item = NSPasteboardItem()
            for (type, data) in map {
                item.setData(data, forType: type)
            }
            pbItems.append(item)
        }
        pb.writeObjects(pbItems)
    }
}

// MARK: - Model Ring Cache

struct ModelCache {
    static func load() -> [String]? {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: kModelCachePath)),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let ts = obj["updated_at"] as? TimeInterval,
              Date().timeIntervalSince1970 - ts < kModelCacheTTL,
              let models = obj["models"] as? [String],
              models.count >= 2 else {
            return nil
        }
        return models
    }

    static func save(_ models: [String]) {
        guard models.count >= 2 else { return }
        let payload: [String: Any] = [
            "updated_at": Date().timeIntervalSince1970,
            "models": models,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted]) {
            try? data.write(to: URL(fileURLWithPath: kModelCachePath), options: .atomic)
        }
    }
}

// MARK: - Low-Level Accessibility Helpers

func axAttr(_ elem: AXUIElement, _ attr: String) -> AnyObject? {
    var value: AnyObject?
    let err = AXUIElementCopyAttributeValue(elem, attr as CFString, &value)
    return err == .success ? value : nil
}

func axString(_ elem: AXUIElement, _ attr: String) -> String {
    return (axAttr(elem, attr) as? String) ?? ""
}

func axInt(_ elem: AXUIElement, _ attr: String) -> Int? {
    if let n = axAttr(elem, attr) as? Int { return n }
    if let n = axAttr(elem, attr) as? NSNumber { return n.intValue }
    return nil
}

func axBool(_ elem: AXUIElement, _ attr: String) -> Bool? {
    if let b = axAttr(elem, attr) as? Bool { return b }
    if let n = axAttr(elem, attr) as? NSNumber { return n.boolValue }
    return nil
}

func axChildren(_ elem: AXUIElement) -> [AXUIElement] {
    return (axAttr(elem, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

func axActions(_ elem: AXUIElement) -> [String] {
    var names: CFArray?
    if AXUIElementCopyActionNames(elem, &names) == .success, let arr = names as? [String] {
        return arr
    }
    return []
}

func axIsSettable(_ elem: AXUIElement, _ attr: String) -> Bool {
    var settable: DarwinBoolean = false
    let err = AXUIElementIsAttributeSettable(elem, attr as CFString, &settable)
    return err == .success && settable.boolValue
}

@discardableResult
func axPress(_ elem: AXUIElement) -> AXError {
    return AXUIElementPerformAction(elem, kAXPressAction as CFString)
}

func axFindFirst(
    _ root: AXUIElement,
    maxDepth: Int = 16,
    skipRoles: Set<String> = [],
    where pred: (AXUIElement) -> Bool
) -> AXUIElement? {
    if pred(root) { return root }
    if maxDepth <= 0 { return nil }
    let role = axString(root, kAXRoleAttribute)
    if skipRoles.contains(role) { return nil }
    for child in axChildren(root) {
        if let found = axFindFirst(child, maxDepth: maxDepth - 1, skipRoles: skipRoles, where: pred) {
            return found
        }
    }
    return nil
}

func axFindAll(
    _ root: AXUIElement,
    maxDepth: Int = 16,
    skipRoles: Set<String> = [],
    where pred: (AXUIElement) -> Bool,
    out: inout [AXUIElement]
) {
    if pred(root) { out.append(root) }
    if maxDepth <= 0 { return }
    let role = axString(root, kAXRoleAttribute)
    if skipRoles.contains(role) { return }
    for child in axChildren(root) {
        axFindAll(child, maxDepth: maxDepth - 1, skipRoles: skipRoles, where: pred, out: &out)
    }
}

let kMainPaneSkipRoles: Set<String> = ["AXOutline", "AXColumn", "AXScrollBar", "AXToolbar", "AXRow", "AXCell"]
let kPanelSkipRoles: Set<String> = ["AXOutline", "AXColumn", "AXScrollBar", "AXBrowser"]
let kAuxWindowIds: Set<String> = ["open-panel", "janus.sidebarSearchSheet"]

func cleanModelName(_ raw: String) -> String {
    var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let suffixes = [
        "，选择模型",
        ", 选择模型",
        ", select model",
        ", Select model",
        ", choose model",
        ", Choose model",
        "，模型选择器",
    ]
    for suf in suffixes {
        if s.hasSuffix(suf) {
            s = String(s.dropLast(suf.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            break
        }
    }
    return s
}

func normalizeDirPath(_ raw: String) -> String {
    let expanded = (raw as NSString).expandingTildeInPath
    let url = URL(fileURLWithPath: expanded).standardizedFileURL.resolvingSymlinksInPath()
    var p = url.path
    while p.count > 1 && p.hasSuffix("/") {
        p.removeLast()
    }
    return p
}

func runOsascript(_ script: String) {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
    proc.arguments = ["-e", script]
    proc.standardOutput = Pipe()
    proc.standardError = Pipe()
    try? proc.run()
    proc.waitUntilExit()
}

func parseSidebarStatus(_ raw: String) -> (cleanTitle: String, status: String) {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let runningSuffixes = ["，进行中", ", 进行中", ", in progress", ", In progress", ", running", ", Running"]
    let attentionSuffixes = ["，需要注意", ", 需要注意", ", needs attention", ", Needs attention", ", waiting", ", Waiting"]
    let readySuffixes = ["，准备就绪", ", 准备就绪", "，已完成", ", 已完成", ", ready", ", Ready", ", done", ", Done", ", completed", ", Completed"]

    func stripQuotes(_ s: String) -> String {
        if s.hasPrefix("“") && s.hasSuffix("”") && s.count >= 2 {
            return String(s.dropFirst().dropLast())
        }
        return s
    }

    for suf in runningSuffixes where trimmed.hasSuffix(suf) {
        let core = String(trimmed.dropLast(suf.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        return (stripQuotes(core), "running")
    }
    for suf in attentionSuffixes where trimmed.hasSuffix(suf) {
        let core = String(trimmed.dropLast(suf.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        return (stripQuotes(core), "needs_attention")
    }
    for suf in readySuffixes where trimmed.hasSuffix(suf) {
        let core = String(trimmed.dropLast(suf.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        return (stripQuotes(core), "ready")
    }
    return (trimmed, "idle")
}

func cleanSidebarTitle(_ raw: String) -> String {
    return parseSidebarStatus(raw).cleanTitle
}

/// Normalize model names so English/Chinese aliases ("carbon high", "Carbon 高", "helium", "氦", "auto", "自动") match cleanly.
func canonicalModelKey(_ raw: String) -> String {
    var s = raw.lowercased()
        .replacingOccurrences(of: "-", with: " ")
        .replacingOccurrences(of: "_", with: " ")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    while s.contains("  ") {
        s = s.replacingOccurrences(of: "  ", with: " ")
    }
    let tokens = s.split(separator: " ").map { tok -> String in
        switch String(tok) {
        case "high", "高": return "high"
        case "medium", "med", "mid", "中": return "medium"
        case "low", "低": return "low"
        case "auto", "自动": return "auto"
        case "helium", "氦": return "helium"
        case "hydrogen", "氢": return "hydrogen"
        default: return String(tok)
        }
    }
    return tokens.joined(separator: " ")
}

func baseModelKey(_ raw: String) -> String {
    let tierWords: Set<String> = ["high", "medium", "low"]
    let tokens = canonicalModelKey(raw).split(separator: " ").map(String.init).filter { !tierWords.contains($0) }
    return tokens.joined(separator: " ")
}

func modelExactMatch(_ actual: String, _ desired: String) -> Bool {
    if actual.caseInsensitiveCompare(desired) == .orderedSame { return true }
    return canonicalModelKey(actual) == canonicalModelKey(desired)
}

func modelBaseMatch(_ actual: String, _ desired: String) -> Bool {
    let a = baseModelKey(actual)
    let d = baseModelKey(desired)
    return !a.isEmpty && a == d
}

func splitSearchRowDescription(_ raw: String) -> (title: String, timeAgo: String?) {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    // Chinese UI: "<title>、<relative_time>", English UI: "<title>, <relative_time>"
    for sep in ["、", ", "] {
        if let range = trimmed.range(of: sep, options: .backwards) {
            let tail = String(trimmed[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            let head = String(trimmed[..<range.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !head.isEmpty && tail.count <= 20 {
                return (head, tail)
            }
        }
    }
    return (trimmed, nil)
}

// MARK: - Gemini App Controller

final class GeminiBridge {
    let app: NSRunningApplication
    let axApp: AXUIElement
    let pid: pid_t

    init(autoLaunch: Bool = true) throws {
        guard AXIsProcessTrusted() else {
            throw BridgeError(
                "accessibility_not_trusted",
                "macOS Accessibility permission is not granted for this process. Please enable it in System Settings > Privacy & Security > Accessibility."
            )
        }

        if let running = NSRunningApplication.runningApplications(withBundleIdentifier: kGeminiBundleID).first {
            self.app = running
            self.pid = running.processIdentifier
            self.axApp = AXUIElementCreateApplication(running.processIdentifier)
            return
        }

        guard autoLaunch else {
            throw BridgeError("gemini_not_running", "Gemini.app is not running.")
        }

        let appURL = URL(fileURLWithPath: "/Applications/Gemini.app")
        guard FileManager.default.fileExists(atPath: appURL.path) else {
            throw BridgeError("gemini_not_installed", "Gemini.app was not found at /Applications/Gemini.app.")
        }

        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        let sema = DispatchSemaphore(value: 0)
        var launchErr: Error?
        NSWorkspace.shared.openApplication(at: appURL, configuration: config) { _, err in
            launchErr = err
            sema.signal()
        }
        _ = sema.wait(timeout: .now() + 8.0)
        if let e = launchErr {
            throw BridgeError("launch_failed", "Failed to launch Gemini.app: \(e.localizedDescription)")
        }

        var foundApp: NSRunningApplication?
        for _ in 0..<40 {
            if let r = NSRunningApplication.runningApplications(withBundleIdentifier: kGeminiBundleID).first {
                foundApp = r
                break
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
        guard let running = foundApp else {
            throw BridgeError("launch_timeout", "Timed out waiting for Gemini.app process to start.")
        }
        self.app = running
        self.pid = running.processIdentifier
        self.axApp = AXUIElementCreateApplication(running.processIdentifier)
    }

    func getMainWindow(ensureOpen: Bool = true) throws -> AXUIElement {
        func findCandidate() -> AXUIElement? {
            guard let wins = axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement], !wins.isEmpty else {
                return nil
            }
            let candidates = wins.filter { !kAuxWindowIds.contains(axString($0, kAXIdentifierAttribute)) }
            if let standard = candidates.first(where: {
                axString($0, kAXSubroleAttribute) == "AXStandardWindow" &&
                (axString($0, kAXTitleAttribute).hasPrefix("Gemini") ||
                 axFindFirst($0, maxDepth: 10, skipRoles: kMainPaneSkipRoles, where: { axString($0, kAXIdentifierAttribute) == "tab_stop_model_selector" }) != nil)
            }) {
                return standard
            }
            if let standard = candidates.first(where: { axString($0, kAXSubroleAttribute) == "AXStandardWindow" }) {
                return standard
            }
            return candidates.first
        }

        if let w = findCandidate() {
            return w
        }

        guard ensureOpen else {
            throw BridgeError("no_window", "Gemini.app has no open window.")
        }

        runOsascript("tell application \"Gemini\" to reopen")

        for _ in 0..<24 {
            Thread.sleep(forTimeInterval: 0.25)
            if let w = findCandidate() {
                return w
            }
        }

        let openProc = Process()
        openProc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        openProc.arguments = ["-g", "-a", "Gemini"]
        try? openProc.run()
        openProc.waitUntilExit()

        for _ in 0..<20 {
            Thread.sleep(forTimeInterval: 0.25)
            if let w = findCandidate() {
                return w
            }
        }

        throw BridgeError("no_window", "Could not open a Gemini.app window. Please open Gemini.app manually once.")
    }

    func findMenuItem(cmdChar: String, modifiers: Int) -> AXUIElement? {
        guard let mbObj = axAttr(axApp, kAXMenuBarAttribute) else { return nil }
        let mb = mbObj as! AXUIElement
        return axFindFirst(mb, maxDepth: 8) { elem in
            axString(elem, kAXRoleAttribute) == "AXMenuItem" &&
            axString(elem, "AXMenuItemCmdChar").uppercased() == cmdChar.uppercased() &&
            axInt(elem, "AXMenuItemCmdModifiers") == modifiers
        }
    }

    func findModelSelector(in win: AXUIElement) -> AXUIElement? {
        return axFindFirst(win, maxDepth: 12, skipRoles: kMainPaneSkipRoles) {
            axString($0, kAXIdentifierAttribute) == "tab_stop_model_selector"
        }
    }

    func currentModel(in win: AXUIElement) -> String {
        guard let btn = findModelSelector(in: win) else { return "" }
        return cleanModelName(axString(btn, kAXDescriptionAttribute))
    }

    func isGenerating(in win: AXUIElement) -> Bool {
        return axFindFirst(win, maxDepth: 12, skipRoles: kMainPaneSkipRoles) {
            axString($0, kAXIdentifierAttribute) == "stop_button"
        } != nil
    }

    func findComposerTextArea(in win: AXUIElement) -> AXUIElement? {
        return axFindFirst(win, maxDepth: 15, skipRoles: kMainPaneSkipRoles) {
            axString($0, kAXRoleAttribute) == "AXTextArea" && axIsSettable($0, kAXValueAttribute)
        }
    }

    func isInChatView(in win: AXUIElement) -> Bool {
        return findComposerTextArea(in: win) != nil || findModelSelector(in: win) != nil
    }

    func ensureChatView(in win: AXUIElement, preferMode: String? = nil) throws {
        if isInChatView(in: win) {
            return
        }
        try startNewChat(in: win, mode: preferMode ?? "ask")
    }

    func findSendButton(in win: AXUIElement) -> AXUIElement? {
        return axFindFirst(win, maxDepth: 12, skipRoles: kMainPaneSkipRoles) {
            axString($0, kAXIdentifierAttribute) == "send_button"
        }
    }

    func findStopButton(in win: AXUIElement) -> AXUIElement? {
        return axFindFirst(win, maxDepth: 12, skipRoles: kMainPaneSkipRoles) {
            axString($0, kAXIdentifierAttribute) == "stop_button"
        }
    }

    func detectInputMode(in win: AXUIElement) -> String {
        if let ta = findComposerTextArea(in: win) {
            let desc = axString(ta, kAXDescriptionAttribute)
            if desc.contains("分配任务") || desc.localizedCaseInsensitiveContains("assign") || desc.localizedCaseInsensitiveContains("task") {
                return "assign"
            }
            if desc.contains("问问") || desc.contains("接下来") || desc.localizedCaseInsensitiveContains("ask") {
                return "ask"
            }
        }
        if findFolderTriggerButton(in: win) != nil {
            return "assign"
        }
        return "unknown"
    }

    // MARK: - Folder / Workspace Mounting

    struct FolderState {
        let mountedName: String?
        let removeButton: AXUIElement?
        let triggerButton: AXUIElement?
    }

    func inspectFolderState(in win: AXUIElement) -> FolderState {
        guard let modelBtn = findModelSelector(in: win),
              let parentObj = axAttr(modelBtn, kAXParentAttribute) else {
            return FolderState(mountedName: nil, removeButton: nil, triggerButton: nil)
        }
        let container = parentObj as! AXUIElement
        let siblings = axChildren(container)

        for (idx, elem) in siblings.enumerated() where axString(elem, kAXRoleAttribute) == "AXButton" {
            let desc = axString(elem, kAXDescriptionAttribute)
            let help = axString(elem, kAXHelpAttribute)
            let isExcludedRemove =
                desc.contains("工具") || help.contains("工具") ||
                desc.contains("设备") || help.contains("设备") ||
                desc.localizedCaseInsensitiveContains("tool") ||
                desc.localizedCaseInsensitiveContains("device")
            if !isExcludedRemove &&
               (help == "移除此选择" || help.localizedCaseInsensitiveContains("remove this selection") || desc == "移除") {
                if idx + 1 < siblings.count {
                    let next = siblings[idx + 1]
                    if axString(next, kAXRoleAttribute) == "AXButton" {
                        let name = axString(next, kAXDescriptionAttribute)
                        return FolderState(mountedName: name, removeButton: elem, triggerButton: next)
                    }
                }
            }
        }

        for elem in siblings where axString(elem, kAXRoleAttribute) == "AXButton" {
            let desc = axString(elem, kAXDescriptionAttribute)
            let help = axString(elem, kAXHelpAttribute)
            if desc == "文件夹" || help == "文件夹" || desc.caseInsensitiveCompare("Folder") == .orderedSame || help.caseInsensitiveCompare("Folder") == .orderedSame {
                return FolderState(mountedName: nil, removeButton: nil, triggerButton: elem)
            }
        }

        return FolderState(mountedName: nil, removeButton: nil, triggerButton: nil)
    }

    func findFolderTriggerButton(in win: AXUIElement) -> AXUIElement? {
        return inspectFolderState(in: win).triggerButton
    }

    struct SavedFolderItem {
        let name: String
        let rawPath: String
        let normalizedPath: String
        let element: AXUIElement
    }

    func openFolderMenu(in win: AXUIElement) throws -> (menu: AXUIElement, items: [SavedFolderItem], addButton: AXUIElement?) {
        var state = inspectFolderState(in: win)
        if state.triggerButton == nil {
            if let assignBtn = axFindFirst(win, maxDepth: 12, skipRoles: kMainPaneSkipRoles, where: {
                axString($0, kAXIdentifierAttribute) == "chat-input-mode-assign"
            }) {
                axPress(assignBtn)
                Thread.sleep(forTimeInterval: 0.3)
                state = inspectFolderState(in: win)
            }
        }

        guard let trigger = state.triggerButton else {
            throw BridgeError(
                "folder_button_not_found",
                "Could not find the Folder button in Gemini.app. Make sure Gemini is in Task ('assign') mode or start a new chat with mode='assign'."
            )
        }

        DispatchQueue.global(qos: .userInteractive).async {
            _ = axPress(trigger)
        }

        var foundMenu: AXUIElement?
        for _ in 0..<25 {
            Thread.sleep(forTimeInterval: 0.1)
            if let m = axFindFirst(win, maxDepth: 12, skipRoles: kMainPaneSkipRoles, where: {
                axString($0, kAXRoleAttribute) == "AXMenu"
            }) {
                foundMenu = m
                break
            }
        }
        guard let menu = foundMenu else {
            throw BridgeError("folder_menu_failed", "Folder menu did not open after clicking the Folder button.")
        }

        var menuItems: [AXUIElement] = []
        axFindAll(menu, maxDepth: 6, skipRoles: ["AXScrollBar"], where: {
            axString($0, kAXRoleAttribute) == "AXMenuItem"
        }, out: &menuItems)

        var saved: [SavedFolderItem] = []
        var addButton: AXUIElement?
        for item in menuItems {
            let cid = axString(item, kAXIdentifierAttribute)
            let title = axString(item, kAXTitleAttribute)
            let val = axString(item, kAXValueAttribute)
            if cid == "performAction" || title.contains("添加新文件夹") || title.localizedCaseInsensitiveContains("add new folder") {
                addButton = item
            } else if !val.isEmpty && (val.hasPrefix("~") || val.hasPrefix("/")) {
                saved.append(SavedFolderItem(
                    name: title,
                    rawPath: val,
                    normalizedPath: normalizeDirPath(val),
                    element: item
                ))
            }
        }
        return (menu, saved, addButton)
    }

    func sendEscapeToPid() {
        let src = CGEventSource(stateID: .hidSystemState)
        if let escDown = CGEvent(keyboardEventSource: src, virtualKey: 53, keyDown: true),
           let escUp = CGEvent(keyboardEventSource: src, virtualKey: 53, keyDown: false) {
            escDown.postToPid(pid)
            escUp.postToPid(pid)
            Thread.sleep(forTimeInterval: 0.15)
        }
    }

    func listSavedFolders(in win: AXUIElement) throws -> (mounted: String?, folders: [[String: String]]) {
        try ensureChatView(in: win, preferMode: "assign")
        let stateBefore = inspectFolderState(in: win)
        let (_, items, _) = try openFolderMenu(in: win)
        let list = items.map { ["name": $0.name, "path": $0.rawPath, "resolved_path": $0.normalizedPath] }
        sendEscapeToPid()
        if axFindFirst(win, maxDepth: 10, skipRoles: kMainPaneSkipRoles, where: { axString($0, kAXRoleAttribute) == "AXMenu" }) != nil {
            runOsascript("tell application \"System Events\" to key code 53")
        }
        return (stateBefore.mountedName, list)
    }

    /// Locate macOS NSOpenPanel across both top-level app windows and sheets attached to the main window.
    func findOpenPanel(in win: AXUIElement) -> AXUIElement? {
        let wins = (axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
        if let p = wins.first(where: { axString($0, kAXIdentifierAttribute) == "open-panel" }) {
            return p
        }
        if let sheets = axAttr(win, "AXSheets") as? [AXUIElement],
           let p = sheets.first(where: { axString($0, kAXIdentifierAttribute) == "open-panel" }) {
            return p
        }
        return axFindFirst(win, maxDepth: 4, skipRoles: ["AXScrollBar", "AXTable", "AXOutline"], where: {
            axString($0, kAXIdentifierAttribute) == "open-panel"
        })
    }

    /// Cleanly dismiss any lingering NSOpenPanel left behind by an earlier interrupted attempt.
    func dismissStaleOpenPanel(in win: AXUIElement) {
        guard let panel = findOpenPanel(in: win) else { return }
        if axFindFirst(panel, maxDepth: 6, skipRoles: kPanelSkipRoles, where: {
            axString($0, kAXIdentifierAttribute) == "GoToWindow"
        }) != nil {
            sendEscapeToPid()
            Thread.sleep(forTimeInterval: 0.2)
        }
        if let cancel = axFindFirst(panel, maxDepth: 8, skipRoles: kPanelSkipRoles, where: {
            axString($0, kAXIdentifierAttribute) == "CancelButton"
        }) {
            axPress(cancel)
        } else {
            sendEscapeToPid()
        }
        for _ in 0..<15 {
            Thread.sleep(forTimeInterval: 0.1)
            if findOpenPanel(in: win) == nil { break }
        }
    }

    /// Detect and auto-approve Gemini.app folder-access modal dialogs
    /// (e.g. "要允许 Gemini 访问 “<folder>” 中的文件吗？" / "Allow Gemini to access files in ...").
    @discardableResult
    func autoApproveFolderAccessDialog(in win: AXUIElement) -> Bool {
        var approvedAny = false
        for _ in 0..<2 {
            let sheet = extractSheetPendingActions(in: win)
            guard !sheet.actions.isEmpty,
                  let approveBtn = pickApproveAction(from: sheet.actions) else {
                break
            }
            axPress(approveBtn.element)
            approvedAny = true
            // Wait briefly for the modal alert/sheet to dismiss cleanly
            for _ in 0..<18 {
                Thread.sleep(forTimeInterval: 0.12)
                if extractSheetPendingActions(in: win).actions.isEmpty {
                    break
                }
            }
        }
        return approvedAny
    }

    func attachFolder(in win: AXUIElement, directoryPath: String) throws -> (mountedName: String, resolvedPath: String, viaSavedMenu: Bool) {
        let resolved = normalizeDirPath(directoryPath)
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: resolved, isDirectory: &isDir), isDir.boolValue else {
            throw BridgeError("directory_not_found", "Directory does not exist: \(directoryPath) (resolved: \(resolved))")
        }
        let expectedName = URL(fileURLWithPath: resolved).lastPathComponent

        // Pre-flight: clear any lingering folder-access confirmation modal or stale open-panel before opening menu
        _ = autoApproveFolderAccessDialog(in: win)
        dismissStaleOpenPanel(in: win)

        try ensureChatView(in: win, preferMode: "assign")

        let (_, savedItems, initialAddButton) = try openFolderMenu(in: win)

        // Fast path: folder is already registered in Gemini's saved folder menu
        if let match = savedItems.first(where: { $0.normalizedPath == resolved }) {
            DispatchQueue.global(qos: .userInteractive).async {
                _ = axPress(match.element)
            }
            for _ in 0..<30 {
                Thread.sleep(forTimeInterval: 0.12)
                _ = autoApproveFolderAccessDialog(in: win)
                let st = inspectFolderState(in: win)
                if st.mountedName == match.name || st.mountedName == expectedName {
                    return (st.mountedName ?? expectedName, resolved, true)
                }
            }
            _ = autoApproveFolderAccessDialog(in: win)
            let st = inspectFolderState(in: win)
            return (st.mountedName ?? expectedName, resolved, true)
        }

        // Slow path: brand-new folder via NSOpenPanel (with 1 automatic retry to eliminate transient open_panel_timeout)
        guard var addBtn = initialAddButton else {
            sendEscapeToPid()
            throw BridgeError("add_folder_button_not_found", "Could not find 'Add new folder…' item in Gemini folder menu.")
        }

        var openPanel: AXUIElement?
        for attempt in 0..<2 {
            if attempt > 0 {
                sendEscapeToPid()
                _ = autoApproveFolderAccessDialog(in: win)
                dismissStaleOpenPanel(in: win)
                runOsascript("tell application \"Gemini\" to activate")
                Thread.sleep(forTimeInterval: 0.25)
                let (_, retrySaved, retryAddBtn) = try openFolderMenu(in: win)
                if let match = retrySaved.first(where: { $0.normalizedPath == resolved }) {
                    DispatchQueue.global(qos: .userInteractive).async {
                        _ = axPress(match.element)
                    }
                    for _ in 0..<30 {
                        Thread.sleep(forTimeInterval: 0.12)
                        _ = autoApproveFolderAccessDialog(in: win)
                        let st = inspectFolderState(in: win)
                        if st.mountedName == match.name || st.mountedName == expectedName {
                            return (st.mountedName ?? expectedName, resolved, true)
                        }
                    }
                    let st = inspectFolderState(in: win)
                    return (st.mountedName ?? expectedName, resolved, true)
                }
                guard let freshAddBtn = retryAddBtn else {
                    sendEscapeToPid()
                    throw BridgeError("add_folder_button_not_found", "Could not find 'Add new folder…' item in Gemini folder menu.")
                }
                addBtn = freshAddBtn
            }

            let btnToPress = addBtn
            DispatchQueue.global(qos: .userInteractive).async {
                _ = axPress(btnToPress)
            }

            let maxTicks = (attempt == 0) ? 35 : 45
            for tick in 0..<maxTicks {
                Thread.sleep(forTimeInterval: 0.15)
                if let p = findOpenPanel(in: win) {
                    openPanel = p
                    break
                }
                if tick > 4 && tick % 6 == 0 {
                    _ = autoApproveFolderAccessDialog(in: win)
                }
            }
            if openPanel != nil {
                break
            }
        }

        guard let panel = openPanel else {
            sendEscapeToPid()
            _ = autoApproveFolderAccessDialog(in: win)
            throw BridgeError("open_panel_timeout", "macOS folder picker (open-panel) did not appear.")
        }

        // Save user's frontmost app AND full multi-type clipboard (preserves images/RTF/files)
        let prevFront = NSWorkspace.shared.frontmostApplication
        let savedClipboard = ClipboardSnapshot.capture()

        defer {
            savedClipboard.restore()
            if let prev = prevFront, prev.processIdentifier != self.pid {
                prev.activate()
            }
        }

        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(resolved, forType: .string)

        runOsascript("""
        tell application "Gemini" to activate
        delay 0.35
        tell application "System Events"
            tell process "Gemini"
                keystroke "g" using {command down, shift down}
                delay 0.5
                keystroke "a" using command down
                delay 0.1
                keystroke "v" using command down
                delay 0.45
                key code 36
                delay 0.65
            end tell
        end tell
        """)

        var okEnabled = false
        var okBtnRef: AXUIElement?
        var retriedReturn = false
        for tick in 0..<24 {
            let gtOpen = axFindFirst(panel, maxDepth: 6, skipRoles: kPanelSkipRoles, where: {
                axString($0, kAXIdentifierAttribute) == "GoToWindow"
            }) != nil
            if gtOpen && tick == 8 && !retriedReturn {
                retriedReturn = true
                runOsascript("""
                tell application "System Events"
                    tell process "Gemini"
                        key code 36
                    end tell
                end tell
                """)
            }
            if !gtOpen, let ok = axFindFirst(panel, maxDepth: 8, skipRoles: kPanelSkipRoles, where: {
                axString($0, kAXIdentifierAttribute) == "OKButton"
            }) {
                okBtnRef = ok
                if axBool(ok, kAXEnabledAttribute) == true {
                    okEnabled = true
                    break
                }
            }
            Thread.sleep(forTimeInterval: 0.15)
        }

        guard okEnabled, let okBtn = okBtnRef else {
            // Dismiss GoToWindow first if still open, then cancel open-panel cleanly
            if axFindFirst(panel, maxDepth: 6, skipRoles: kPanelSkipRoles, where: {
                axString($0, kAXIdentifierAttribute) == "GoToWindow"
            }) != nil {
                sendEscapeToPid()
                Thread.sleep(forTimeInterval: 0.2)
            }
            if let cancel = axFindFirst(panel, maxDepth: 8, skipRoles: kPanelSkipRoles, where: {
                axString($0, kAXIdentifierAttribute) == "CancelButton"
            }) {
                axPress(cancel)
            }
            throw BridgeError(
                "folder_select_failed",
                "Failed to navigate macOS folder picker to '\(resolved)'. Ensure the path exists and is accessible."
            )
        }

        axPress(okBtn)

        // Wait for open-panel to close, automatically approve Gemini's folder-access confirmation modal
        // ("要允许 Gemini 访问 “<folder>” 中的文件吗？" -> "允许"), and confirm the folder is mounted.
        for _ in 0..<55 {
            Thread.sleep(forTimeInterval: 0.15)
            if findOpenPanel(in: win) == nil {
                _ = autoApproveFolderAccessDialog(in: win)
                let st = inspectFolderState(in: win)
                if let name = st.mountedName, !name.isEmpty, extractSheetPendingActions(in: win).actions.isEmpty {
                    return (name, resolved, false)
                }
            }
        }

        if autoApproveFolderAccessDialog(in: win) {
            for _ in 0..<12 {
                Thread.sleep(forTimeInterval: 0.15)
                let st = inspectFolderState(in: win)
                if let name = st.mountedName, !name.isEmpty {
                    return (name, resolved, false)
                }
            }
        }

        let st = inspectFolderState(in: win)
        return (st.mountedName ?? expectedName, resolved, false)
    }

    // MARK: - Sidebar & Full-History Conversation Search

    func ensureSidebarVisible(in win: AXUIElement) -> AXUIElement? {
        let skip: Set<String> = ["AXColumn", "AXScrollBar", "AXToolbar", "AXRow", "AXCell"]
        if let outline = axFindFirst(win, maxDepth: 10, skipRoles: skip, where: { axString($0, kAXRoleAttribute) == "AXOutline" }) {
            return outline
        }
        if let toggle = axFindFirst(win, maxDepth: 10, skipRoles: kMainPaneSkipRoles, where: { axString($0, kAXIdentifierAttribute) == "sidebar_toggle" }) {
            axPress(toggle)
            for _ in 0..<12 {
                Thread.sleep(forTimeInterval: 0.15)
                if let outline = axFindFirst(win, maxDepth: 10, skipRoles: skip, where: { axString($0, kAXRoleAttribute) == "AXOutline" }) {
                    return outline
                }
            }
        }
        return nil
    }

    struct SidebarItem {
        let id: String
        let title: String
        let rawTitle: String
        let status: String // "idle", "running", "needs_attention"
        let kind: String // "conversation" or "notebook"
        let element: AXUIElement
    }

    func listSidebarItems(in win: AXUIElement, autoExpand: Bool = true, maxConversations: Int? = nil) -> [SidebarItem] {
        let skip: Set<String> = ["AXColumn", "AXScrollBar", "AXToolbar", "AXRow", "AXCell"]
        let outline: AXUIElement? = autoExpand
            ? ensureSidebarVisible(in: win)
            : axFindFirst(win, maxDepth: 10, skipRoles: skip, where: { axString($0, kAXRoleAttribute) == "AXOutline" })
        guard let outline = outline else { return [] }

        var items: [SidebarItem] = []
        var convCount = 0
        for child in axChildren(outline) where axString(child, kAXRoleAttribute) == "AXRow" {
            for cell in axChildren(child) where axString(cell, kAXRoleAttribute) == "AXCell" {
                for sub in axChildren(cell) where axString(sub, kAXRoleAttribute) == "AXButton" {
                    let rawId = axString(sub, kAXIdentifierAttribute)
                    let rawTitle = axString(sub, kAXDescriptionAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
                    if rawId.hasPrefix("sidebar.conversation.") {
                        let convId = String(rawId.dropFirst("sidebar.conversation.".count))
                        let parsed = parseSidebarStatus(rawTitle)
                        items.append(SidebarItem(
                            id: convId,
                            title: parsed.cleanTitle,
                            rawTitle: rawTitle,
                            status: parsed.status,
                            kind: "conversation",
                            element: sub
                        ))
                        convCount += 1
                        if let limit = maxConversations, convCount >= limit {
                            return items
                        }
                    } else if rawId.hasPrefix("notebooks/") {
                        items.append(SidebarItem(
                            id: rawId,
                            title: rawTitle,
                            rawTitle: rawTitle,
                            status: "idle",
                            kind: "notebook",
                            element: sub
                        ))
                    }
                }
            }
        }
        return items
    }

    func currentWindowTitleClean(in win: AXUIElement) -> String {
        var cleanTitle = axString(win, kAXTitleAttribute)
        if cleanTitle.hasPrefix("Gemini - ") {
            cleanTitle = String(cleanTitle.dropFirst("Gemini - ".count))
        } else if cleanTitle == "Gemini" {
            cleanTitle = ""
        }
        return cleanTitle
    }

    func inferCurrentConversation(in win: AXUIElement, resolveId: Bool = true) -> (id: String?, title: String) {
        let cleanTitle = currentWindowTitleClean(in: win)
        if cleanTitle.isEmpty || cleanTitle == "新对话" || cleanTitle == "New chat" {
            return (nil, cleanTitle)
        }
        guard resolveId else {
            return (nil, cleanTitle)
        }
        let items = listSidebarItems(in: win, autoExpand: false)
        if let exact = items.first(where: { $0.kind == "conversation" && (cleanSidebarTitle($0.title) == cleanTitle || $0.title == cleanTitle) }) {
            return (exact.id, cleanTitle)
        }
        return (nil, cleanTitle)
    }

    struct SearchHit {
        let id: String
        let title: String
        let timeAgo: String?
        let element: AXUIElement
    }

    func openSearchSheet(in win: AXUIElement) throws -> AXUIElement {
        func findSheet() -> AXUIElement? {
            let wins = (axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
            return wins.first(where: { axString($0, kAXIdentifierAttribute) == "janus.sidebarSearchSheet" })
        }

        if let existing = findSheet() {
            return existing
        }

        if let searchBtn = axFindFirst(win, maxDepth: 10, skipRoles: kMainPaneSkipRoles, where: {
            axString($0, kAXIdentifierAttribute) == "sidebar_header_search"
        }) {
            axPress(searchBtn)
        } else if let menuItem = findMenuItem(cmdChar: "F", modifiers: 1) {
            axPress(menuItem)
        } else {
            throw BridgeError("search_button_not_found", "Could not find Gemini.app sidebar search button or ⇧⌘F menu item.")
        }

        for _ in 0..<25 {
            Thread.sleep(forTimeInterval: 0.12)
            if let sh = findSheet() {
                return sh
            }
        }
        throw BridgeError("search_sheet_timeout", "Gemini.app search sheet did not appear.")
    }

    func closeSearchSheet(_ sheet: AXUIElement) {
        if let closeBtn = axFindFirst(sheet, maxDepth: 6, skipRoles: ["AXScrollBar"], where: {
            axString($0, kAXIdentifierAttribute) == "gemini_search_close_button"
        }) {
            axPress(closeBtn)
            Thread.sleep(forTimeInterval: 0.15)
            return
        }
        sendEscapeToPid()
    }

    func collectSearchHits(in sheet: AXUIElement, limit: Int) -> [SearchHit] {
        var btns: [AXUIElement] = []
        axFindAll(sheet, maxDepth: 8, skipRoles: ["AXScrollBar"], where: {
            axString($0, kAXRoleAttribute) == "AXButton" &&
            axString($0, kAXIdentifierAttribute).hasPrefix("gemini_search_row_")
        }, out: &btns)

        var hits: [SearchHit] = []
        for btn in btns {
            let rawId = axString(btn, kAXIdentifierAttribute)
            let convId = String(rawId.dropFirst("gemini_search_row_".count))
            let (title, timeAgo) = splitSearchRowDescription(axString(btn, kAXDescriptionAttribute))
            hits.append(SearchHit(id: convId, title: title, timeAgo: timeAgo, element: btn))
            if hits.count >= limit { break }
        }
        return hits
    }

    func searchConversations(in win: AXUIElement, query: String, limit: Int = 25, closeAfter: Bool = true) throws -> (sheet: AXUIElement, hits: [SearchHit]) {
        let sheet = try openSearchSheet(in: win)
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)

        if let tf = axFindFirst(sheet, maxDepth: 6, skipRoles: ["AXScrollBar"], where: {
            axString($0, kAXIdentifierAttribute) == "gemini_search_text_field"
        }) {
            if !q.isEmpty {
                AXUIElementSetAttributeValue(tf, kAXValueAttribute as CFString, q as CFTypeRef)
                // Wait briefly for search results to update
                Thread.sleep(forTimeInterval: 0.75)
            } else {
                // Ensure search field is cleared if reused
                if !axString(tf, kAXValueAttribute).isEmpty {
                    AXUIElementSetAttributeValue(tf, kAXValueAttribute as CFString, "" as CFTypeRef)
                    Thread.sleep(forTimeInterval: 0.4)
                }
            }
        }

        let hits = collectSearchHits(in: sheet, limit: max(1, limit))
        if closeAfter {
            closeSearchSheet(sheet)
        }
        return (sheet, hits)
    }

    // MARK: - Transcript, File Artifact Cards & Live Task Inspection

    struct PendingAction {
        let index: Int
        let id: String
        let label: String
        let description: String
        let element: AXUIElement
    }

    struct TouchedFile {
        let name: String
        let timestamp: String?
    }

    struct TranscriptMessage {
        let role: String // "user" or "assistant"
        let content: String
        let thinkingSummary: String?
        let progressSteps: [String]
        let pendingActions: [PendingAction]
        let touchedFiles: [TouchedFile]
        let completed: Bool
        let copyButton: AXUIElement?
    }

    func findTranscriptRows(in win: AXUIElement) -> [AXUIElement] {
        guard let contentCol = axFindFirst(win, maxDepth: 12, skipRoles: kMainPaneSkipRoles, where: {
            axString($0, kAXRoleAttribute) == "AXColumn" &&
            axString($0, kAXIdentifierAttribute) == "content"
        }) else {
            return []
        }
        guard let parentObj = axAttr(contentCol, kAXParentAttribute) else {
            return []
        }
        let tableGroup = parentObj as! AXUIElement
        return axChildren(tableGroup).filter {
            axString($0, kAXRoleAttribute) == "AXRow" &&
            axString($0, kAXSubroleAttribute) == "AXTableRow"
        }
    }

    func isActionBar(_ elem: AXUIElement) -> AXUIElement? {
        guard axString(elem, kAXRoleAttribute) == "AXGroup" else { return nil }
        let children = axChildren(elem)
        var copyBtn: AXUIElement?
        var hasThumb = false
        for c in children where axString(c, kAXRoleAttribute) == "AXButton" {
            let cid = axString(c, kAXIdentifierAttribute)
            let cdesc = axString(c, kAXDescriptionAttribute)
            if cid.hasPrefix("thumb-up") || cid.hasPrefix("thumb-down") {
                hasThumb = true
            }
            if cid == "copy-button" && (cdesc == "Copy response" || cdesc == "复制回答" || cdesc.lowercased().contains("copy response")) {
                copyBtn = c
            }
        }
        if hasThumb {
            if copyBtn == nil {
                copyBtn = children.first(where: { axString($0, kAXIdentifierAttribute) == "copy-button" })
            }
            return copyBtn ?? elem
        }
        return nil
    }

    func isThinkingToggle(_ elem: AXUIElement) -> Bool {
        guard axString(elem, kAXRoleAttribute) == "AXButton" else { return false }
        let cid = axString(elem, kAXIdentifierAttribute)
        if cid.hasPrefix("code-widget-") || cid == "copy-button" || cid == "cua_artifact_open_button" { return false }
        let val = axString(elem, kAXValueAttribute)
        let toggleValues = ["已收起", "已展开", "Collapsed", "Expanded", "Show thinking", "Hide thinking"]
        return toggleValues.contains(val)
    }

    func isThinkingHeading(_ text: String) -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let markers = [
            "正在深入思考", "正在思考", "正在处理", "思考过程",
            "Thinking", "Deep thinking", "Working", "Just a sec",
            "Show thinking", "Thought for",
        ]
        return markers.contains(where: { t.localizedCaseInsensitiveContains($0) })
    }

    func isWidgetOrNonApprovalButton(_ btn: AXUIElement) -> Bool {
        let cid = axString(btn, kAXIdentifierAttribute)
        let desc = axString(btn, kAXDescriptionAttribute)
        let title = axString(btn, kAXTitleAttribute)
        let label = !title.isEmpty ? title : desc

        if isThinkingToggle(btn) { return true }
        if cid == "cua_artifact_open_button" ||
           cid.hasPrefix("code-widget-") || cid == "copy-button" ||
           cid.hasPrefix("thumb-up") || cid.hasPrefix("thumb-down") {
            return true
        }
        let ignoreLabels = [
            "Good response", "Bad response", "Regenerate", "Copy response", "More actions",
            "答得好", "答得不好", "重新生成", "复制回答", "更多操作",
            "复制", "下载代码", "复制表格", "查看备份", "View backup", "Copy", "Download",
            "打开", "Open", "查看", "View", "预览", "Preview", "展开", "收起",
        ]
        if ignoreLabels.contains(where: { label == $0 || desc == $0 }) {
            return true
        }
        if desc.count > 80 || desc.contains("\n") {
            return true
        }
        return false
    }

    func extractProgressSteps(from elem: AXUIElement) -> [String] {
        var texts: [AXUIElement] = []
        axFindAll(elem, maxDepth: 8, skipRoles: ["AXScrollBar"], where: {
            axString($0, kAXRoleAttribute) == "AXStaticText"
        }, out: &texts)
        var steps: [String] = []
        for t in texts {
            let v = axString(t, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
            if v.isEmpty || v == "info" || v == "完成" || v == "Done" || v.count > 200 {
                continue
            }
            if !steps.contains(v) {
                steps.append(v)
            }
        }
        return steps
    }

    /// Select the positive approval button from pending confirmation actions, strictly excluding deny/cancel buttons.
    /// Uses tiered priority so persistent/session-wide approvals (Tier 1) always beat standard allow/connect/authorize
    /// buttons (Tier 2), which in turn always beat one-time allow / continue buttons (Tier 3).
    static func pickApproveActionStatic(from actions: [PendingAction]) -> PendingAction? {
        let denyKeywords = [
            "拒绝", "不允许", "不同意", "取消", "停止", "中止", "跳过", "关闭", "删除", "否认", "撤回", "移除",
            "以后再说", "暂不", "下次再说", "稍后", "放弃", "断开", "取消关联",
            "deny", "reject", "cancel", "stop", "abort", "decline", "skip", "dismiss",
            "disallow", "block", "delete", "remove", "don't", "do not",
            "not now", "later", "never", "disconnect", "unlink", "revoke",
        ]
        let denyExact = ["否", "不", "no"]

        let candidates = actions.filter { act in
            let trimmedLabel = act.label.trimmingCharacters(in: .whitespacesAndNewlines)
            let combined = "\(trimmedLabel) \(act.description)".trimmingCharacters(in: .whitespacesAndNewlines)
            let lower = combined.lowercased()
            if denyExact.contains(trimmedLabel.lowercased()) {
                return false
            }
            return !denyKeywords.contains(where: { lower.contains($0) })
        }
        guard !candidates.isEmpty else { return nil }

        let onceOnlyMarkers = ["允许一次", "允许本次", "仅本次", "allow once", "allow this time"]
        func isOnceOnly(_ act: PendingAction) -> Bool {
            let lower = "\(act.label) \(act.description)".lowercased()
            return onceOnlyMarkers.contains(where: { lower.contains($0) })
        }

        func matchTier(_ keywords: [String], pool: [PendingAction]) -> PendingAction? {
            for kw in keywords {
                if let hit = pool.first(where: {
                    $0.label.trimmingCharacters(in: .whitespacesAndNewlines).caseInsensitiveCompare(kw) == .orderedSame
                }) {
                    return hit
                }
            }
            for kw in keywords {
                if let hit = pool.first(where: {
                    $0.label.localizedCaseInsensitiveContains(kw) || $0.description.localizedCaseInsensitiveContains(kw)
                }) {
                    return hit
                }
            }
            return nil
        }

        // Tier 1: Persistent / session-wide allow (exact & substring beat any one-time button)
        let tier1Persistent = [
            "始终允许", "总是允许", "永久允许", "本对话始终允许", "始终同意", "始终信任",
            "允许全部", "允许所有", "全部允许",
            "always allow", "allow always", "allow for this chat", "allow for this conversation",
            "allow in this chat", "allow all", "always trust", "always approve",
        ]
        if let hit = matchTier(tier1Persistent, pool: candidates) {
            return hit
        }

        // Tier 2: Standard allow, connect, associate, grant, authorize, approve, trust, enable (excluding once-only buttons)
        let tier2Pool = candidates.filter { !isOnceOnly($0) }
        let tier2Standard = [
            "允许", "立即连接", "连接", "立即关联", "关联", "授予权限", "授予", "授权",
            "批准", "同意", "确认", "接受", "信任", "启用", "开启",
            "allow", "connect", "associate", "grant access", "grant", "authorize",
            "approve", "confirm", "accept", "trust", "enable",
        ]
        if let hit = matchTier(tier2Standard, pool: tier2Pool) {
            return hit
        }

        // Tier 3: One-time allow, continue, proceed, run, execute
        let tier3OnceOrContinue = [
            "允许本次", "允许一次", "仅本次允许", "继续", "执行", "运行", "开始", "好的", "是",
            "allow once", "allow this time", "continue", "proceed", "run", "execute", "yes", "ok", "start",
        ]
        return matchTier(tier3OnceOrContinue, pool: candidates)
    }

    func pickApproveAction(from actions: [PendingAction]) -> PendingAction? {
        return GeminiBridge.pickApproveActionStatic(from: actions)
    }

    /// Fallback scan for window-level confirmation AXSheets / AXDialogs / secondary modal AXWindows
    /// (e.g., macOS "要允许 Gemini 访问 “<folder>” 中的文件吗？", extension connect, or desktop permission sheets).
    /// Strictly excludes open-panel, the main chat window itself, and conversation search sheets to avoid false clicks.
    func extractSheetPendingActions(in win: AXUIElement) -> (actions: [PendingAction], prompt: String) {
        var candidates: [AXUIElement] = []
        func appendUnique(_ elem: AXUIElement) {
            if !candidates.contains(where: { CFEqual($0, elem) }) {
                candidates.append(elem)
            }
        }

        // 1. Direct AXSheets attached to the main window (macOS NSAlert / SwiftUI .alert sheet modal)
        if let directSheets = axAttr(win, "AXSheets") as? [AXUIElement] {
            for s in directSheets where axString(s, kAXIdentifierAttribute) != "open-panel" {
                appendUnique(s)
            }
        }

        // 2. Nested AXSheet / AXDialog elements inside the main window hierarchy (up to depth 6)
        var nestedDialogs: [AXUIElement] = []
        axFindAll(win, maxDepth: 6, skipRoles: ["AXScrollBar", "AXTable", "AXOutline"], where: {
            let role = axString($0, kAXRoleAttribute)
            let subrole = axString($0, kAXSubroleAttribute)
            guard role == "AXSheet" || role == "AXDialog" || subrole == "AXDialog" || subrole == "AXSystemDialog" else {
                return false
            }
            if axString($0, kAXIdentifierAttribute) == "open-panel" { return false }
            if CFEqual($0, win) { return false }
            return true
        }, out: &nestedDialogs)
        for d in nestedDialogs {
            appendUnique(d)
        }

        // 3. Secondary app-level modal dialog AXWindows (e.g., SwiftUI alert presented as a separate modal AXWindow)
        let appWins = (axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
        for w in appWins {
            if CFEqual(w, win) { continue }
            if axString(w, kAXIdentifierAttribute) == "open-panel" { continue }
            let role = axString(w, kAXRoleAttribute)
            let subrole = axString(w, kAXSubroleAttribute)
            let isModal = axBool(w, "AXModal") == true
            let looksLikeDialog =
                role == "AXSheet" ||
                role == "AXDialog" ||
                subrole == "AXDialog" ||
                subrole == "AXSystemDialog" ||
                subrole == "AXFloatingWindow" ||
                isModal
            if looksLikeDialog {
                appendUnique(w)
            } else if role == "AXWindow" {
                // Also inspect small/untitled non-chat helper windows (no sidebar outline & no composer text area)
                let hasMainChrome =
                    axFindFirst(w, maxDepth: 5, skipRoles: ["AXScrollBar"], where: {
                        let r = axString($0, kAXRoleAttribute)
                        return r == "AXOutline" || r == "AXTextArea"
                    }) != nil
                if !hasMainChrome {
                    appendUnique(w)
                }
            }
        }

        for container in candidates {
            // Skip conversation search sheet or any sheet/dialog containing a search or text input field
            let hasInputField = axFindFirst(container, maxDepth: 6, skipRoles: ["AXScrollBar"], where: {
                let r = axString($0, kAXRoleAttribute)
                return r == "AXSearchField" || r == "AXTextField"
            }) != nil
            if hasInputField { continue }

            var btns: [AXUIElement] = []
            axFindAll(container, maxDepth: 8, skipRoles: ["AXScrollBar"], where: {
                axString($0, kAXRoleAttribute) == "AXButton" && axActions($0).contains("AXPress")
            }, out: &btns)

            var actions: [PendingAction] = []
            for btn in btns {
                if isWidgetOrNonApprovalButton(btn) { continue }
                let cid = axString(btn, kAXIdentifierAttribute)
                let title = axString(btn, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
                let desc = axString(btn, kAXDescriptionAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
                let label = !title.isEmpty ? title : desc
                if label.isEmpty { continue }
                actions.append(PendingAction(
                    index: actions.count,
                    id: cid,
                    label: label,
                    description: desc,
                    element: btn
                ))
            }

            // Only treat the container as an approval dialog if it actually offers a recognizable positive approval action
            if !actions.isEmpty && pickApproveAction(from: actions) != nil {
                var texts: [AXUIElement] = []
                axFindAll(container, maxDepth: 6, skipRoles: ["AXScrollBar"], where: {
                    axString($0, kAXRoleAttribute) == "AXStaticText"
                }, out: &texts)
                let promptText = texts
                    .map { axString($0, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                    .joined(separator: "\n")
                return (actions, promptText)
            }
        }

        // 4. Fallback for SwiftUI in-window modal overlay alerts rendered as plain AXGroup (no AXSheet/AXDialog role),
        //    such as "要允许 Gemini 访问 “<folder>” 中的文件吗？" / "Allow Gemini to access files in ...".
        let alertPhrases = [
            "要允许 gemini 访问",
            "allow gemini to access",
            "处理与此文件夹相关的任务",
            "允许 gemini 连接到",
            "allow gemini to connect",
        ]
        var alertTexts: [AXUIElement] = []
        axFindAll(win, maxDepth: 14, skipRoles: ["AXScrollBar", "AXTable", "AXOutline", "AXMenu", "AXToolbar"], where: {
            guard axString($0, kAXRoleAttribute) == "AXStaticText" else { return false }
            let val = axString($0, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !val.isEmpty else { return false }
            return alertPhrases.contains(where: { val.contains($0) })
        }, out: &alertTexts)

        for txt in alertTexts {
            var cur: AXUIElement? = txt
            for _ in 0..<5 {
                guard let parentObj = cur.flatMap({ axAttr($0, kAXParentAttribute) }) else { break }
                let parent = parentObj as! AXUIElement
                if CFEqual(parent, win) { break }
                cur = parent

                var btns: [AXUIElement] = []
                axFindAll(parent, maxDepth: 6, skipRoles: ["AXScrollBar", "AXTable", "AXOutline"], where: {
                    axString($0, kAXRoleAttribute) == "AXButton" && axActions($0).contains("AXPress")
                }, out: &btns)

                var actions: [PendingAction] = []
                for btn in btns {
                    if isWidgetOrNonApprovalButton(btn) { continue }
                    let cid = axString(btn, kAXIdentifierAttribute)
                    let title = axString(btn, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
                    let desc = axString(btn, kAXDescriptionAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
                    let label = !title.isEmpty ? title : desc
                    if label.isEmpty { continue }
                    actions.append(PendingAction(
                        index: actions.count,
                        id: cid,
                        label: label,
                        description: desc,
                        element: btn
                    ))
                }

                // A genuine alert modal overlay has a small button bar (1..4 buttons) with a recognizable approval action
                if actions.count >= 1 && actions.count <= 4 && pickApproveAction(from: actions) != nil {
                    var texts: [AXUIElement] = []
                    axFindAll(parent, maxDepth: 6, skipRoles: ["AXScrollBar"], where: {
                        axString($0, kAXRoleAttribute) == "AXStaticText"
                    }, out: &texts)
                    let promptText = texts
                        .map { axString($0, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines) }
                        .filter { !$0.isEmpty }
                        .joined(separator: "\n")
                    return (actions, promptText)
                }
            }
        }
        return ([], "")
    }

    /// Resolve pending approval actions from the active incomplete assistant turn, falling back to window AXSheet dialogs.
    func resolvePendingActions(in win: AXUIElement, msgs: [TranscriptMessage]) -> (actions: [PendingAction], promptExcerpt: String, fromSheet: Bool) {
        if let lastAsst = msgs.last(where: { $0.role == "assistant" }),
           !lastAsst.completed,
           !lastAsst.pendingActions.isEmpty {
            let excerpt = !lastAsst.content.isEmpty
                ? lastAsst.content
                : lastAsst.progressSteps.joined(separator: "\n")
            return (lastAsst.pendingActions, excerpt, false)
        }
        let sheet = extractSheetPendingActions(in: win)
        if !sheet.actions.isEmpty {
            return (sheet.actions, sheet.prompt, true)
        }
        return ([], "", false)
    }

    func extractPendingActions(from host: AXUIElement, upToIndex endIndex: Int, skipIndices: Set<Int>) -> [PendingAction] {
        let children = axChildren(host)
        var buttons: [AXUIElement] = []
        for i in 0..<min(endIndex, children.count) {
            if skipIndices.contains(i) { continue }
            let c = children[i]
            if isThinkingToggle(c) { continue }
            axFindAll(c, maxDepth: 8, skipRoles: ["AXScrollBar"], where: {
                axString($0, kAXRoleAttribute) == "AXButton" && axActions($0).contains("AXPress")
            }, out: &buttons)
        }
        var actions: [PendingAction] = []
        for btn in buttons {
            if isWidgetOrNonApprovalButton(btn) { continue }
            let cid = axString(btn, kAXIdentifierAttribute)
            let title = axString(btn, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
            let desc = axString(btn, kAXDescriptionAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
            let label = !title.isEmpty ? title : desc
            if label.isEmpty { continue }
            actions.append(PendingAction(
                index: actions.count,
                id: cid,
                label: label,
                description: desc,
                element: btn
            ))
        }
        return actions
    }

    func readTranscript(in win: AXUIElement, allowClipboardFallback: Bool = false) -> [TranscriptMessage] {
        let rows = findTranscriptRows(in: win)
        var messages: [TranscriptMessage] = []

        for row in rows {
            guard let cell = axChildren(row).first(where: { axString($0, kAXRoleAttribute) == "AXCell" }),
                  let host = axChildren(cell).first(where: { axString($0, kAXRoleAttribute) == "AXGroup" }) else {
                continue
            }
            let children = axChildren(host)
            if children.isEmpty { continue }

            var actionBarIndex: Int?
            var copyBtn: AXUIElement?
            for (i, c) in children.enumerated() {
                if let found = isActionBar(c) {
                    actionBarIndex = i
                    if axString(found, kAXRoleAttribute) == "AXButton" {
                        copyBtn = found
                    }
                    break
                }
            }
            let isCompletedAssistant = (actionBarIndex != nil)

            let headings = children.filter { axString($0, kAXRoleAttribute) == "AXHeading" }
            if !isCompletedAssistant && !headings.isEmpty {
                let headingText = headings.map { elem -> String in
                    let d = axString(elem, kAXDescriptionAttribute)
                    if !d.isEmpty { return d }
                    let v = axString(elem, kAXValueAttribute)
                    if !v.isEmpty { return v }
                    return axString(elem, kAXTitleAttribute)
                }.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)

                let looksLikeAssistantProgress =
                    isThinkingHeading(headingText) ||
                    (children.count > 1 && messages.last?.role == "user")

                if !looksLikeAssistantProgress {
                    if !headingText.isEmpty {
                        messages.append(TranscriptMessage(
                            role: "user",
                            content: headingText,
                            thinkingSummary: nil,
                            progressSteps: [],
                            pendingActions: [],
                            touchedFiles: [],
                            completed: true,
                            copyButton: nil
                        ))
                    }
                    continue
                }
            }

            if !isCompletedAssistant {
                var allTextParts: [String] = []
                for c in children {
                    let d = axString(c, kAXDescriptionAttribute)
                    let v = axString(c, kAXValueAttribute)
                    if !d.isEmpty { allTextParts.append(d) }
                    if !v.isEmpty { allTextParts.append(v) }
                }
                let joined = allTextParts.joined(separator: " ")
                if joined.contains("Gemini 是一款 AI 工具") ||
                   joined.contains("Gemini can make mistakes") ||
                   joined.contains("Gemini may display inaccurate info") ||
                   joined.contains("已为本次任务备份关联文件夹中的文件") ||
                   joined.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    continue
                }
                if messages.last?.role != "user" {
                    continue
                }
            }

            let contentEndIndex = actionBarIndex ?? children.count

            // Identify file artifact card groups: [AXStaticText(filename), AXStaticText(timestamp), AXButton(id=cua_artifact_open_button)]
            var artifactIndices = Set<Int>()
            var touchedFiles: [TouchedFile] = []
            for i in 0..<contentEndIndex {
                let c = children[i]
                if axString(c, kAXRoleAttribute) == "AXButton" &&
                   axString(c, kAXIdentifierAttribute) == "cua_artifact_open_button" {
                    artifactIndices.insert(i)
                    var fileName: String? = nil
                    var ts: String? = nil
                    if i >= 1 && axString(children[i - 1], kAXRoleAttribute) == "AXStaticText" {
                        let v1 = axString(children[i - 1], kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
                        if i >= 2 && axString(children[i - 2], kAXRoleAttribute) == "AXStaticText" {
                            let v2 = axString(children[i - 2], kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
                            fileName = v2
                            ts = v1
                            artifactIndices.insert(i - 1)
                            artifactIndices.insert(i - 2)
                        } else {
                            fileName = v1
                            artifactIndices.insert(i - 1)
                        }
                    }
                    if let name = fileName, !name.isEmpty {
                        touchedFiles.append(TouchedFile(name: name, timestamp: ts))
                    }
                }
            }

            var thinkingSummary: String? = nil
            var progressSteps: [String] = []
            var contentParts: [String] = []

            for i in 0..<contentEndIndex {
                if artifactIndices.contains(i) { continue }
                let c = children[i]
                let role = axString(c, kAXRoleAttribute)

                if isThinkingToggle(c) {
                    let t = axString(c, kAXDescriptionAttribute)
                    if !t.isEmpty {
                        thinkingSummary = t
                    }
                    continue
                }
                if role == "AXHeading" {
                    let hd = axString(c, kAXDescriptionAttribute)
                    if isThinkingHeading(hd) {
                        thinkingSummary = hd
                        continue
                    }
                }

                if !isCompletedAssistant {
                    let steps = extractProgressSteps(from: c)
                    for st in steps where !progressSteps.contains(st) {
                        progressSteps.append(st)
                    }
                }

                let desc = axString(c, kAXDescriptionAttribute)
                let val = axString(c, kAXValueAttribute)
                let candidate = !desc.isEmpty ? desc : val
                let cleaned = candidate.replacingOccurrences(of: "\u{FFFC}", with: "")
                if !cleaned.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    contentParts.append(cleaned)
                }
            }

            let pendingActions = isCompletedAssistant
                ? []
                : extractPendingActions(from: host, upToIndex: contentEndIndex, skipIndices: artifactIndices)

            var fullContent = contentParts.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)

            if fullContent.isEmpty && isCompletedAssistant && allowClipboardFallback, let btn = copyBtn {
                fullContent = copyUsingButton(btn)
            }

            messages.append(TranscriptMessage(
                role: "assistant",
                content: fullContent,
                thinkingSummary: thinkingSummary,
                progressSteps: progressSteps,
                pendingActions: pendingActions,
                touchedFiles: touchedFiles,
                completed: isCompletedAssistant,
                copyButton: copyBtn
            ))
        }

        return messages
    }

    func copyUsingButton(_ btn: AXUIElement) -> String {
        let saved = ClipboardSnapshot.capture()
        let pb = NSPasteboard.general
        let beforeChange = pb.changeCount
        axPress(btn)
        var result = ""
        for _ in 0..<15 {
            Thread.sleep(forTimeInterval: 0.08)
            if pb.changeCount != beforeChange {
                result = pb.string(forType: .string) ?? ""
                break
            }
        }
        saved.restore()
        return result.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func formatTouchedFiles(_ files: [TouchedFile]) -> [[String: String]] {
        return files.map { f in
            var d = ["name": f.name]
            if let ts = f.timestamp, !ts.isEmpty { d["timestamp"] = ts }
            return d
        }
    }

    /// Computes a structured snapshot of the active task/conversation state.
    /// Pass `resolveConversationId: false` inside polling loops to skip full sidebar traversal (5-10x faster).
    func inspectTaskSnapshot(
        in win: AXUIElement,
        allowClipboardFallback: Bool = false,
        resolveConversationId: Bool = true
    ) -> [String: Any] {
        let generating = isGenerating(in: win)
        let msgs = readTranscript(in: win, allowClipboardFallback: allowClipboardFallback)
        let conv = inferCurrentConversation(in: win, resolveId: resolveConversationId)
        let folderState = inspectFolderState(in: win)
        let model = currentModel(in: win)

        let lastMsg = msgs.last
        let lastAssistant = msgs.last(where: { $0.role == "assistant" })
        let resolvedPending = resolvePendingActions(in: win, msgs: msgs)
        let pendingActions = resolvedPending.actions
        let progressSteps = lastAssistant?.progressSteps ?? []
        let touchedFiles = lastAssistant?.touchedFiles ?? []

        let state: String
        if !pendingActions.isEmpty {
            state = "needs_approval"
        } else if generating {
            state = "running"
        } else if let la = lastAssistant, !la.completed {
            state = "waiting_for_input"
        } else if lastMsg?.role == "user" {
            state = "running"
        } else if let la = lastAssistant, la.completed {
            state = "completed"
        } else {
            state = "idle"
        }

        var out: [String: Any] = [
            "ok": true,
            "state": state,
            "is_generating": generating,
            "conversation_title": conv.title,
            "model": model,
            "mode": detectInputMode(in: win),
            "turn_count": msgs.filter { $0.role == "assistant" }.count,
            "progress_steps": progressSteps,
            "latest_response": lastAssistant?.content ?? "",
            "pending_actions": pendingActions.map { act -> [String: Any] in
                ["index": act.index, "id": act.id, "label": act.label, "description": act.description]
            },
        ]
        if !touchedFiles.isEmpty {
            out["touched_files"] = formatTouchedFiles(touchedFiles)
        }
        if let cid = conv.id { out["conversation_id"] = cid }
        if let mounted = folderState.mountedName { out["mounted_folder"] = mounted }
        if let thinking = lastAssistant?.thinkingSummary { out["thinking_summary"] = thinking }
        if state == "needs_approval" || state == "waiting_for_input" {
            let fallbackPrompt = !resolvedPending.promptExcerpt.isEmpty
                ? resolvedPending.promptExcerpt
                : (lastAssistant?.content ?? progressSteps.joined(separator: "\n"))
            out["pending_prompt"] = fallbackPrompt
        }
        return out
    }

    // MARK: - Actions

    func startNewChat(in win: AXUIElement, mode: String = "ask") throws {
        if let menuItem = findMenuItem(cmdChar: "O", modifiers: 1) {
            axPress(menuItem)
        } else if let btn = axFindFirst(win, maxDepth: 10, where: {
            axString($0, kAXRoleAttribute) == "AXButton" &&
            axString($0, kAXHelpAttribute).contains("⇧⌘O")
        }) {
            axPress(btn)
        } else {
            throw BridgeError("new_chat_button_not_found", "Could not find the New Chat menu item or button.")
        }

        for _ in 0..<25 {
            Thread.sleep(forTimeInterval: 0.15)
            let hasToggle = axFindFirst(win, maxDepth: 10, skipRoles: kMainPaneSkipRoles, where: {
                axString($0, kAXIdentifierAttribute) == "chat-input-mode-toggle"
            }) != nil
            let hasComposer = findComposerTextArea(in: win) != nil
            let rows = findTranscriptRows(in: win)
            if hasToggle || (hasComposer && rows.isEmpty) {
                break
            }
        }

        let targetId = (mode.lowercased() == "assign") ? "chat-input-mode-assign" : "chat-input-mode-ask"
        if let modeBtn = axFindFirst(win, maxDepth: 10, skipRoles: kMainPaneSkipRoles, where: {
            axString($0, kAXIdentifierAttribute) == targetId
        }) {
            axPress(modeBtn)
            Thread.sleep(forTimeInterval: 0.2)
        }
    }

    func openConversation(in win: AXUIElement, query: String) throws -> (id: String, title: String, kind: String) {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let qClean = q.hasPrefix("sidebar.conversation.")
            ? String(q.dropFirst("sidebar.conversation.".count))
            : q

        func waitForWindowSwitch(expectedTitle: String, ticks: Int = 14) -> Bool {
            let cleanExpected = cleanSidebarTitle(expectedTitle)
            for _ in 0..<ticks {
                Thread.sleep(forTimeInterval: 0.15)
                let cur = currentWindowTitleClean(in: win)
                if !cleanExpected.isEmpty && (cur == cleanExpected || cur.contains(cleanExpected) || cleanExpected.contains(cur)) {
                    Thread.sleep(forTimeInterval: 0.25)
                    return true
                }
            }
            return false
        }

        // 1. Fast path: check visible sidebar first
        let items = listSidebarItems(in: win, autoExpand: true)
        if let target =
            items.first(where: { $0.id == qClean || $0.id == q }) ??
            items.first(where: { cleanSidebarTitle($0.title) == q || $0.title == q }) ??
            items.first(where: { $0.title.localizedCaseInsensitiveContains(q) }) {
            let cleanExpected = cleanSidebarTitle(target.title)
            if currentWindowTitleClean(in: win) == cleanExpected {
                return (target.id, cleanExpected, target.kind)
            }
            axPress(target.element)
            if waitForWindowSwitch(expectedTitle: target.title, ticks: 12) {
                return (target.id, cleanExpected, target.kind)
            }
            // Retry via AXScrollToVisible + AXPress if button was off-viewport in AXOutline
            AXUIElementPerformAction(target.element, "AXScrollToVisible" as CFString)
            Thread.sleep(forTimeInterval: 0.15)
            axPress(target.element)
            if waitForWindowSwitch(expectedTitle: target.title, ticks: 10) {
                return (target.id, cleanExpected, target.kind)
            }
            // Fall through to search sheet if sidebar row press didn't switch!
        }

        // 2. Reliable fallback: open via janus.sidebarSearchSheet (works for scrolled & historical conversations!)
        let isIdQuery = qClean.hasPrefix("c_")
        let (sheet, hits) = try searchConversations(in: win, query: isIdQuery ? "" : q, limit: 80, closeAfter: false)
        let matchedHit =
            hits.first(where: { $0.id == qClean || $0.id == q }) ??
            hits.first(where: { $0.title == q }) ??
            hits.first(where: { $0.title.localizedCaseInsensitiveContains(q) })

        if let hit = matchedHit {
            axPress(hit.element)
            if waitForWindowSwitch(expectedTitle: hit.title, ticks: 20) {
                return (hit.id, hit.title, "conversation")
            }
            // Ensure search sheet is closed if press didn't auto-dismiss it
            closeSearchSheet(sheet)
            return (hit.id, hit.title, "conversation")
        }

        closeSearchSheet(sheet)
        let available = items.prefix(15).map { ["id": $0.id, "title": $0.title, "kind": $0.kind] }
        throw BridgeError(
            "conversation_not_found",
            "Could not find conversation or notebook matching '\(query)' in sidebar or search history.",
            details: ["visible_sidebar_items": available]
        )
    }

    // MARK: - Bidirectional Model Discovery & Switching

    func stepModel(in win: AXUIElement, menuItem: AXUIElement, from prev: String) -> String {
        axPress(menuItem)
        var cur = prev
        for _ in 0..<15 {
            Thread.sleep(forTimeInterval: 0.1)
            cur = currentModel(in: win)
            if cur != prev && !cur.isEmpty { break }
        }
        return cur
    }

    func discoverModels(in win: AXUIElement) throws -> (current: String, models: [String]) {
        try ensureChatView(in: win)
        let start = currentModel(in: win)
        guard !start.isEmpty else {
            throw BridgeError("model_selector_not_found", "Could not find model selector button in Gemini.app.")
        }
        guard let nextItem = findMenuItem(cmdChar: "]", modifiers: 1) else {
            return (start, [start])
        }

        var seen: [String] = [start]
        for _ in 0..<18 {
            let prev = seen.last ?? start
            let cur = stepModel(in: win, menuItem: nextItem, from: prev)
            if cur == start {
                break
            }
            if !cur.isEmpty && !seen.contains(cur) {
                seen.append(cur)
            }
        }

        for _ in 0..<18 {
            if currentModel(in: win) == start { break }
            _ = stepModel(in: win, menuItem: nextItem, from: currentModel(in: win))
        }

        ModelCache.save(seen)
        return (start, seen)
    }

    func selectModel(in win: AXUIElement, target: String) throws -> (selected: String, available: [String], direction: String) {
        try ensureChatView(in: win)
        let desired = target.trimmingCharacters(in: .whitespacesAndNewlines)
        let start = currentModel(in: win)
        guard !start.isEmpty else {
            throw BridgeError("model_selector_not_found", "Could not find model selector button in Gemini.app.")
        }
        if modelExactMatch(start, desired) {
            return (start, ModelCache.load() ?? [start], "none")
        }

        let nextItem = findMenuItem(cmdChar: "]", modifiers: 1)
        let prevItem = findMenuItem(cmdChar: "[", modifiers: 1)
        guard let nextBtn = nextItem else {
            throw BridgeError("next_model_menu_not_found", "Could not find Next Model (⇧⌘]) menu item.")
        }

        // Shortest-path fast route using cached model ring!
        if let cached = ModelCache.load(),
           let startIdx = cached.firstIndex(where: { modelExactMatch($0, start) }),
           let targetIdx = cached.firstIndex(where: { modelExactMatch($0, desired) })
                ?? cached.firstIndex(where: { modelBaseMatch($0, desired) })
                ?? cached.firstIndex(where: { $0.localizedCaseInsensitiveContains(desired) }) {
            let n = cached.count
            let forwardSteps = (targetIdx - startIdx + n) % n
            let backwardSteps = (startIdx - targetIdx + n) % n
            if forwardSteps == 0 {
                return (start, cached, "none")
            }
            let useBackward = (backwardSteps < forwardSteps) && (prevItem != nil)
            let chosenMenu = useBackward ? prevItem! : nextBtn
            let steps = useBackward ? backwardSteps : forwardSteps
            let targetName = cached[targetIdx]

            var cur = start
            for _ in 0..<max(1, steps + 1) {
                if modelExactMatch(cur, targetName) {
                    return (cur, cached, useBackward ? "backward" : "forward")
                }
                cur = stepModel(in: win, menuItem: chosenMenu, from: cur)
                if modelExactMatch(cur, targetName) {
                    return (cur, cached, useBackward ? "backward" : "forward")
                }
            }
        }

        var seen: [String] = [start]
        var cur = start
        for _ in 0..<18 {
            cur = stepModel(in: win, menuItem: nextBtn, from: cur)
            if !cur.isEmpty && !seen.contains(cur) {
                seen.append(cur)
            }
            if modelExactMatch(cur, desired) {
                return (cur, seen, "forward")
            }
            if cur == start {
                break
            }
        }

        ModelCache.save(seen)

        if let fallbackIdx = seen.firstIndex(where: { modelBaseMatch($0, desired) })
            ?? seen.firstIndex(where: { $0.localizedCaseInsensitiveContains(desired) }),
           let startIdx = seen.firstIndex(of: start) {
            let targetName = seen[fallbackIdx]
            let n = seen.count
            let fwd = (fallbackIdx - startIdx + n) % n
            let bwd = (startIdx - fallbackIdx + n) % n
            if fwd == 0 {
                return (start, seen, "none")
            }
            let useBwd = (bwd < fwd) && (prevItem != nil)
            let chosenMenu = useBwd ? prevItem! : nextBtn
            for _ in 0..<18 {
                if modelExactMatch(currentModel(in: win), targetName) {
                    return (targetName, seen, useBwd ? "backward" : "forward")
                }
                _ = stepModel(in: win, menuItem: chosenMenu, from: currentModel(in: win))
            }
        }

        for _ in 0..<18 {
            if currentModel(in: win) == start { break }
            _ = stepModel(in: win, menuItem: nextBtn, from: currentModel(in: win))
        }

        throw BridgeError(
            "model_not_found",
            "Model '\(target)' was not found in Gemini.app.",
            details: ["current_model": start, "available_models": seen]
        )
    }

    func stopGeneration(in win: AXUIElement) -> Bool {
        if let btn = findStopButton(in: win) {
            axPress(btn)
            return true
        }
        return false
    }

    // MARK: - Prompt Submission, Async Dispatch & Polling

    func submitPrompt(
        in win: AXUIElement,
        prompt: String,
        newChat: Bool,
        conversationId: String?,
        mode: String,
        model: String?,
        workspaceDir: String?,
        reuseBoundWorkspace: Bool = false
    ) throws -> (
        beforeCompletedCount: Int,
        beforeLastAssistantContent: String,
        beforeUserCount: Int,
        mountedName: String?,
        resolvedWorkspace: String?,
        textArea: AXUIElement
    ) {
        let hasWorkspace = (workspaceDir != nil && !workspaceDir!.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        let effectiveMode = hasWorkspace ? "assign" : mode
        let trimmedConvId = conversationId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let activeConvId = (trimmedConvId?.isEmpty == false) ? trimmedConvId : nil

        if let convId = activeConvId {
            _ = try openConversation(in: win, query: convId)
        } else if newChat {
            try startNewChat(in: win, mode: effectiveMode)
        } else {
            try ensureChatView(in: win, preferMode: effectiveMode)
        }

        if isGenerating(in: win) {
            throw BridgeError(
                "gemini_busy",
                "Gemini.app is currently generating a response in this conversation. Wait for it to finish, pass new_chat=true, or call gemini_stop first."
            )
        }

        var curFolder = inspectFolderState(in: win)
        if reuseBoundWorkspace,
           activeConvId != nil,
           hasWorkspace,
           curFolder.mountedName == nil,
           curFolder.triggerButton == nil,
           findModelSelector(in: win) == nil {
            for _ in 0..<6 {
                Thread.sleep(forTimeInterval: 0.1)
                if findModelSelector(in: win) != nil {
                    curFolder = inspectFolderState(in: win)
                    break
                }
            }
        }

        var mountedName: String? = curFolder.mountedName
        var resolvedWorkspace: String? = nil
        if let ws = workspaceDir, !ws.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let resolvedWs = normalizeDirPath(ws)
            let expectedName = URL(fileURLWithPath: resolvedWs).lastPathComponent

            if reuseBoundWorkspace, let convId = activeConvId {
                let mismatchError = {
                    BridgeError(
                        "folder_mismatch_on_reuse",
                        "Reused conversation '\(convId)' could not mount expected workspace '\(expectedName)' (current: '\(curFolder.mountedName ?? "none")').",
                        details: [
                            "expected_folder": expectedName,
                            "expected_path": resolvedWs,
                            "mounted_folder": curFolder.mountedName ?? "",
                        ]
                    )
                }

                if curFolder.mountedName == expectedName {
                    mountedName = curFolder.mountedName
                    resolvedWorkspace = resolvedWs
                } else if curFolder.triggerButton != nil {
                    do {
                        let attached = try attachFolder(in: win, directoryPath: ws)
                        let verifiedMounted = inspectFolderState(in: win).mountedName
                        guard attached.mountedName == expectedName && verifiedMounted == expectedName else {
                            throw mismatchError()
                        }
                        mountedName = attached.mountedName
                        resolvedWorkspace = attached.resolvedPath
                    } catch let err as BridgeError where err.code == "folder_mismatch_on_reuse" {
                        throw err
                    } catch {
                        throw mismatchError()
                    }
                } else {
                    throw mismatchError()
                }
            } else {
                let attached = try attachFolder(in: win, directoryPath: ws)
                mountedName = attached.mountedName
                resolvedWorkspace = attached.resolvedPath
            }
        }

        if let m = model, !m.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            _ = try selectModel(in: win, target: m)
        }

        let beforeMessages = readTranscript(in: win)
        let beforeCompletedAssistant = beforeMessages.filter { $0.role == "assistant" && $0.completed }
        let beforeCompletedCount = beforeCompletedAssistant.count
        let beforeLastAssistantContent = beforeCompletedAssistant.last?.content ?? ""
        let beforeUserCount = beforeMessages.filter { $0.role == "user" }.count

        guard let textArea = findComposerTextArea(in: win) else {
            throw BridgeError("composer_not_found", "Could not locate the prompt input field in Gemini.app.")
        }

        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPrompt.isEmpty else {
            throw BridgeError("empty_prompt", "Prompt must not be empty.")
        }

        let setErr = AXUIElementSetAttributeValue(textArea, kAXValueAttribute as CFString, prompt as CFTypeRef)
        if setErr != .success {
            throw BridgeError("set_prompt_failed", "Failed to write prompt to Gemini input field (AXError \(setErr.rawValue)).")
        }

        var sendBtn: AXUIElement?
        for _ in 0..<25 {
            if let btn = findSendButton(in: win) {
                sendBtn = btn
                break
            }
            Thread.sleep(forTimeInterval: 0.12)
        }
        guard let btn = sendBtn else {
            throw BridgeError("send_button_not_found", "Prompt was inserted, but the Send button did not appear.")
        }

        let pressErr = axPress(btn)
        if pressErr != .success {
            throw BridgeError("send_failed", "Failed to press Send button (AXError \(pressErr.rawValue)).")
        }

        return (beforeCompletedCount, beforeLastAssistantContent, beforeUserCount, mountedName, resolvedWorkspace, textArea)
    }

    func dispatchTask(
        prompt: String,
        newChat: Bool,
        conversationId: String?,
        mode: String,
        model: String?,
        workspaceDir: String?,
        reuseBoundWorkspace: Bool = false
    ) throws -> [String: Any] {
        let hasWorkspace = (workspaceDir != nil && !workspaceDir!.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        let effectiveMode = hasWorkspace ? "assign" : mode
        let win = try getMainWindow(ensureOpen: true)
        // Fast: only peek at the top 3 conversations in sidebar instead of scanning all 20+
        let beforeTopConvId = listSidebarItems(in: win, autoExpand: false, maxConversations: 3)
            .first(where: { $0.kind == "conversation" })?.id

        let sub = try submitPrompt(
            in: win,
            prompt: prompt,
            newChat: newChat,
            conversationId: conversationId,
            mode: mode,
            model: model,
            workspaceDir: workspaceDir,
            reuseBoundWorkspace: reuseBoundWorkspace
        )

        var discoveredConvId: String? = conversationId
        var discoveredTitle = ""
        for _ in 0..<18 {
            Thread.sleep(forTimeInterval: 0.3)
            let topItems = listSidebarItems(in: win, autoExpand: false, maxConversations: 3)
            let cleanTitle = currentWindowTitleClean(in: win)

            if !cleanTitle.isEmpty && cleanTitle != "新对话" && cleanTitle != "New chat",
               let exact = topItems.first(where: { $0.kind == "conversation" && $0.title == cleanTitle }) {
                discoveredConvId = exact.id
                discoveredTitle = exact.title
                break
            }
            if newChat, let top = topItems.first(where: { $0.kind == "conversation" }), top.id != beforeTopConvId {
                discoveredConvId = top.id
                discoveredTitle = top.title
                break
            }
            if !newChat && discoveredConvId != nil && isGenerating(in: win) {
                discoveredTitle = cleanTitle
                break
            }
        }

        var snap = inspectTaskSnapshot(in: win, allowClipboardFallback: false, resolveConversationId: discoveredConvId == nil)
        if snap["conversation_id"] == nil, let cid = discoveredConvId {
            snap["conversation_id"] = cid
        }
        if (snap["conversation_title"] as? String ?? "").isEmpty && !discoveredTitle.isEmpty {
            snap["conversation_title"] = discoveredTitle
        }
        let snapMode = (snap["mode"] as? String) ?? ""
        if snapMode.isEmpty || snapMode == "unknown" || (hasWorkspace && sub.mountedName != nil) {
            snap["mode"] = effectiveMode
        }
        if let mounted = sub.mountedName { snap["mounted_folder"] = mounted }
        if let ws = sub.resolvedWorkspace { snap["workspace_dir"] = ws }
        return snap
    }

    func ask(
        prompt: String,
        newChat: Bool,
        conversationId: String?,
        mode: String,
        model: String?,
        workspaceDir: String?,
        timeoutSeconds: Double,
        includeThinking: Bool,
        autoApprove: Bool = true
    ) throws -> [String: Any] {
        let startTime = Date()
        let win = try getMainWindow(ensureOpen: true)

        let sub = try submitPrompt(
            in: win,
            prompt: prompt,
            newChat: newChat,
            conversationId: conversationId,
            mode: mode,
            model: model,
            workspaceDir: workspaceDir
        )

        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let deadline = Date().addingTimeInterval(max(10.0, timeoutSeconds))
        var sawGenerating = false
        var stableTicks = 0
        var approvalTicks = 0
        var lastCandidateText = ""
        var autoApprovedActions: [[String: Any]] = []
        let maxAutoApprovals = 25
        let promptPrefix = String(trimmedPrompt.prefix(60))

        while Date() < deadline {
            Thread.sleep(forTimeInterval: 0.4)

            let generatingNow = isGenerating(in: win)
            let curTextAreaVal = axString(sub.textArea, kAXValueAttribute)
            if generatingNow || curTextAreaVal.isEmpty {
                sawGenerating = true
            }

            let msgs = readTranscript(in: win)
            let completedAssistants = msgs.filter { $0.role == "assistant" && $0.completed }
            let userMsgs = msgs.filter { $0.role == "user" }

            let pending = resolvePendingActions(in: win, msgs: msgs)
            if !pending.actions.isEmpty {
                approvalTicks += 1
                if approvalTicks >= 2 {
                    if autoApprove && autoApprovedActions.count < maxAutoApprovals,
                       let approveBtn = pickApproveAction(from: pending.actions) {
                        axPress(approveBtn.element)
                        autoApprovedActions.append([
                            "label": approveBtn.label,
                            "description": approveBtn.description,
                            "prompt_excerpt": String(pending.promptExcerpt.prefix(200)),
                            "source": pending.fromSheet ? "sheet" : "chat",
                        ])
                        approvalTicks = 0
                        stableTicks = 0
                        Thread.sleep(forTimeInterval: 1.0)
                        continue
                    }
                    if approvalTicks >= 3 {
                        var snap = inspectTaskSnapshot(in: win, allowClipboardFallback: false, resolveConversationId: true)
                        snap["state"] = "needs_approval"
                        snap["elapsed_seconds"] = (Date().timeIntervalSince(startTime) * 100).rounded() / 100
                        if !autoApprovedActions.isEmpty { snap["auto_approved_actions"] = autoApprovedActions }
                        if let ws = sub.resolvedWorkspace { snap["workspace_dir"] = ws }
                        return snap
                    }
                }
                continue
            } else {
                approvalTicks = 0
            }

            if generatingNow {
                stableTicks = 0
                continue
            }

            var hasNewResponse = false
            if sub.beforeCompletedCount == 0 {
                hasNewResponse = !completedAssistants.isEmpty
            } else if completedAssistants.count > sub.beforeCompletedCount {
                hasNewResponse = true
            } else if sawGenerating, let lastUser = userMsgs.last, let lastAsst = msgs.last, lastAsst.role == "assistant" && lastAsst.completed {
                let userMatches = lastUser.content.hasPrefix(promptPrefix) || userMsgs.count > sub.beforeUserCount
                let contentChanged = lastAsst.content != sub.beforeLastAssistantContent
                if userMatches && (contentChanged || !lastAsst.content.isEmpty) {
                    hasNewResponse = true
                }
            }

            if hasNewResponse, let lastAsst = completedAssistants.last {
                if lastAsst.content == lastCandidateText {
                    stableTicks += 1
                } else {
                    lastCandidateText = lastAsst.content
                    stableTicks = 1
                }
                if stableTicks >= 3 {
                    let finalMsgs = readTranscript(in: win, allowClipboardFallback: true)
                    let finalAsst = finalMsgs.last(where: { $0.role == "assistant" && $0.completed }) ?? lastAsst
                    let conv = inferCurrentConversation(in: win, resolveId: true)
                    let elapsed = (Date().timeIntervalSince(startTime) * 100).rounded() / 100

                    var result: [String: Any] = [
                        "ok": true,
                        "state": "completed",
                        "response": finalAsst.content,
                        "model": currentModel(in: win),
                        "conversation_title": conv.title,
                        "elapsed_seconds": elapsed,
                        "turn_count": finalMsgs.filter { $0.role == "assistant" }.count,
                    ]
                    if !finalAsst.touchedFiles.isEmpty {
                        result["touched_files"] = formatTouchedFiles(finalAsst.touchedFiles)
                    }
                    if !autoApprovedActions.isEmpty {
                        result["auto_approved_actions"] = autoApprovedActions
                    }
                    if let cid = conv.id { result["conversation_id"] = cid }
                    if let mounted = sub.mountedName { result["mounted_folder"] = mounted }
                    if let ws = sub.resolvedWorkspace { result["workspace_dir"] = ws }
                    if includeThinking, let thinking = finalAsst.thinkingSummary {
                        result["thinking_summary"] = thinking
                    }
                    return result
                }
            }
        }

        let snap = inspectTaskSnapshot(in: win, allowClipboardFallback: false, resolveConversationId: true)
        throw BridgeError(
            "timeout",
            "Timed out after \(Int(timeoutSeconds))s waiting for Gemini.app to finish responding.",
            details: [
                "state": snap["state"] ?? "running",
                "still_generating": snap["is_generating"] ?? true,
                "progress_steps": snap["progress_steps"] ?? [],
                "pending_actions": snap["pending_actions"] ?? [],
                "auto_approved_actions": autoApprovedActions,
                "partial_response": snap["latest_response"] ?? "",
                "conversation_id": snap["conversation_id"] ?? "",
                "model": snap["model"] ?? "",
            ]
        )
    }

    func respondAction(
        conversationId: String?,
        buttonLabel: String?,
        buttonIndex: Int?,
        replyText: String?
    ) throws -> [String: Any] {
        let win = try getMainWindow(ensureOpen: true)
        if let cid = conversationId, !cid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            _ = try openConversation(in: win, query: cid)
        }

        if let label = buttonLabel, !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let msgs = readTranscript(in: win)
            let actions = resolvePendingActions(in: win, msgs: msgs).actions
            guard let target = actions.first(where: {
                $0.label.caseInsensitiveCompare(label) == .orderedSame ||
                $0.label.localizedCaseInsensitiveContains(label) ||
                $0.description.localizedCaseInsensitiveContains(label)
            }) else {
                throw BridgeError(
                    "action_button_not_found",
                    "No pending action button matching '\(label)' found in the latest Gemini response.",
                    details: ["available_actions": actions.map { ["index": $0.index, "label": $0.label, "description": $0.description] }]
                )
            }
            axPress(target.element)
            Thread.sleep(forTimeInterval: 0.6)
            var snap = inspectTaskSnapshot(in: win, resolveConversationId: true)
            snap["clicked_action"] = target.label
            return snap
        }

        if let idx = buttonIndex {
            let msgs = readTranscript(in: win)
            let actions = resolvePendingActions(in: win, msgs: msgs).actions
            guard idx >= 0 && idx < actions.count else {
                throw BridgeError(
                    "action_index_out_of_range",
                    "Pending action button index \(idx) out of range (found \(actions.count)).",
                    details: ["available_actions": actions.map { ["index": $0.index, "label": $0.label] }]
                )
            }
            let target = actions[idx]
            axPress(target.element)
            Thread.sleep(forTimeInterval: 0.6)
            var snap = inspectTaskSnapshot(in: win, resolveConversationId: true)
            snap["clicked_action"] = target.label
            return snap
        }

        if let reply = replyText, !reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return try dispatchTask(
                prompt: reply,
                newChat: false,
                conversationId: conversationId,
                mode: "assign",
                model: nil,
                workspaceDir: nil
            )
        }

        throw BridgeError("missing_response_action", "Specify button_label, button_index, or reply_text.")
    }

    func serializeMessages(
        _ msgs: [TranscriptMessage],
        includeThinking: Bool,
        lastN: Int?
    ) -> (messages: [[String: Any]], totalCount: Int) {
        let total = msgs.count
        let slice: ArraySlice<TranscriptMessage> = (lastN != nil && lastN! > 0 && msgs.count > lastN!)
            ? msgs.suffix(lastN!)
            : msgs[...]
        let dicts: [[String: Any]] = slice.map { m in
            var d: [String: Any] = ["role": m.role, "content": m.content, "completed": m.completed]
            if includeThinking, let t = m.thinkingSummary { d["thinking_summary"] = t }
            if !m.progressSteps.isEmpty { d["progress_steps"] = m.progressSteps }
            if !m.touchedFiles.isEmpty { d["touched_files"] = formatTouchedFiles(m.touchedFiles) }
            return d
        }
        return (dicts, total)
    }
}

// MARK: - CLI Arg Helpers

func parseIntFlag(_ args: [String], _ flag: String) -> Int? {
    if let idx = args.firstIndex(of: flag), idx + 1 < args.count {
        return Int(args[idx + 1])
    }
    return nil
}

func parseStringFlag(_ args: [String], _ flag: String) -> String? {
    if let idx = args.firstIndex(of: flag), idx + 1 < args.count {
        return args[idx + 1]
    }
    return nil
}

// MARK: - CLI Entrypoint

let args = Array(CommandLine.arguments.dropFirst())
guard let subcommand = args.first else {
    emitError(BridgeError("missing_command", "Usage: gemini-ax <status|list-models|select-model|list-conversations|search-conversations|open-conversation|read-conversation|new-chat|list-folders|attach-folder|ask|dispatch-task|task-status|respond-action|stop>"))
}

if kProcessEUID == 0 {
    emitError(BridgeError(
        "running_as_root",
        "Refusing to run gemini-ax as root (sudo). macOS Accessibility permission belongs to the logged-in desktop host app (e.g., Antigravity or Terminal), and running with sudo creates root-owned temp files. Re-run without sudo."
    ))
}

do {
    switch subcommand {
    case "status":
        let trusted = AXIsProcessTrusted()
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: kGeminiBundleID).first
        var out: [String: Any] = [
            "ok": true,
            "accessibility_trusted": trusted,
            "gemini_installed": FileManager.default.fileExists(atPath: "/Applications/Gemini.app"),
            "gemini_running": running != nil,
        ]
        if trusted, let r = running {
            out["pid"] = r.processIdentifier
            let bridge = try GeminiBridge(autoLaunch: false)
            if let win = try? bridge.getMainWindow(ensureOpen: false) {
                let conv = bridge.inferCurrentConversation(in: win, resolveId: true)
                let inChat = bridge.isInChatView(in: win)
                out["window_open"] = true
                out["window_title"] = axString(win, kAXTitleAttribute)
                out["in_chat_view"] = inChat
                out["conversation_title"] = conv.title
                if let cid = conv.id { out["conversation_id"] = cid }
                out["model"] = bridge.currentModel(in: win)
                out["mode"] = bridge.detectInputMode(in: win)
                out["is_generating"] = bridge.isGenerating(in: win)
                if let mounted = bridge.inspectFolderState(in: win).mountedName {
                    out["mounted_folder"] = mounted
                }
                out["sidebar_visible"] = axFindFirst(win, maxDepth: 10, skipRoles: ["AXColumn", "AXScrollBar", "AXToolbar", "AXRow", "AXCell"], where: { axString($0, kAXRoleAttribute) == "AXOutline" }) != nil
            } else {
                out["window_open"] = false
            }
        }
        emitJSON(out)

    case "list-models":
        let discoverAll = args.contains("--discover")
        let lock = FileLock()
        try lock.acquire()
        let bridge = try GeminiBridge(autoLaunch: true)
        let win = try bridge.getMainWindow(ensureOpen: true)
        try bridge.ensureChatView(in: win)
        if discoverAll {
            let (cur, all) = try bridge.discoverModels(in: win)
            emitJSON(["ok": true, "current_model": cur, "models": all])
        } else {
            var out: [String: Any] = ["ok": true, "current_model": bridge.currentModel(in: win)]
            if let cached = ModelCache.load() {
                out["cached_models"] = cached
            }
            emitJSON(out)
        }

    case "select-model":
        guard args.count >= 2 else {
            emitError(BridgeError("missing_arg", "Usage: gemini-ax select-model <model-name>"))
        }
        let target = args.dropFirst().joined(separator: " ")
        let lock = FileLock()
        try lock.acquire()
        let bridge = try GeminiBridge(autoLaunch: true)
        let win = try bridge.getMainWindow(ensureOpen: true)
        let (selected, available, dir) = try bridge.selectModel(in: win, target: target)
        emitJSON(["ok": true, "selected_model": selected, "available_models": available, "direction": dir])

    case "list-conversations":
        let limit = parseIntFlag(args, "--limit")
        let lock = FileLock()
        try lock.acquire()
        let bridge = try GeminiBridge(autoLaunch: true)
        let win = try bridge.getMainWindow(ensureOpen: true)
        let items = bridge.listSidebarItems(in: win, autoExpand: true, maxConversations: limit)
        let conversations = items.filter { $0.kind == "conversation" }.map { item -> [String: Any] in
            var d: [String: Any] = ["id": item.id, "title": item.title, "status": item.status]
            if item.rawTitle != item.title { d["raw_title"] = item.rawTitle }
            return d
        }
        let notebooks = items.filter { $0.kind == "notebook" }.map { ["id": $0.id, "title": $0.title] }
        let cleanTitle = bridge.currentWindowTitleClean(in: win)
        let currentId = items.first(where: { $0.kind == "conversation" && $0.title == cleanTitle })?.id
        var out: [String: Any] = [
            "ok": true,
            "conversations": conversations,
            "notebooks": notebooks,
            "current_title": cleanTitle,
        ]
        if let cid = currentId { out["current_conversation_id"] = cid }
        emitJSON(out)

    case "search-conversations":
        let limit = parseIntFlag(args, "--limit") ?? 25
        var queryParts: [String] = []
        var i = 1
        while i < args.count {
            if args[i] == "--limit" {
                i += 2
            } else {
                queryParts.append(args[i])
                i += 1
            }
        }
        let query = queryParts.joined(separator: " ")
        let lock = FileLock()
        try lock.acquire()
        let bridge = try GeminiBridge(autoLaunch: true)
        let win = try bridge.getMainWindow(ensureOpen: true)
        let (_, hits) = try bridge.searchConversations(in: win, query: query, limit: limit, closeAfter: true)
        let results: [[String: Any]] = hits.map { h in
            var d: [String: Any] = ["id": h.id, "title": h.title]
            if let t = h.timeAgo { d["time_ago"] = t }
            return d
        }
        emitJSON([
            "ok": true,
            "query": query,
            "count": results.count,
            "results": results,
        ])

    case "open-conversation":
        let includeThinking = args.contains("--thinking")
        let lastN = parseIntFlag(args, "--last")
        var queryParts: [String] = []
        var i = 1
        while i < args.count {
            if args[i] == "--thinking" {
                i += 1
            } else if args[i] == "--last" {
                i += 2
            } else {
                queryParts.append(args[i])
                i += 1
            }
        }
        let query = queryParts.joined(separator: " ")
        guard !query.isEmpty else {
            emitError(BridgeError("missing_arg", "Usage: gemini-ax open-conversation <id-or-title> [--thinking] [--last N]"))
        }
        let lock = FileLock()
        try lock.acquire()
        let bridge = try GeminiBridge(autoLaunch: true)
        let win = try bridge.getMainWindow(ensureOpen: true)
        let opened = try bridge.openConversation(in: win, query: query)
        let msgs = bridge.readTranscript(in: win, allowClipboardFallback: true)
        let (msgDicts, totalCount) = bridge.serializeMessages(msgs, includeThinking: includeThinking, lastN: lastN)
        var out: [String: Any] = [
            "ok": true,
            "id": opened.id,
            "title": opened.title,
            "kind": opened.kind,
            "model": bridge.currentModel(in: win),
            "total_messages": totalCount,
            "returned_messages": msgDicts.count,
            "messages": msgDicts,
        ]
        if let mounted = bridge.inspectFolderState(in: win).mountedName {
            out["mounted_folder"] = mounted
        }
        emitJSON(out)

    case "read-conversation":
        let includeThinking = args.contains("--thinking")
        let lastN = parseIntFlag(args, "--last")
        let lock = FileLock()
        try lock.acquire()
        let bridge = try GeminiBridge(autoLaunch: true)
        let win = try bridge.getMainWindow(ensureOpen: true)
        let msgs = bridge.readTranscript(in: win, allowClipboardFallback: true)
        let conv = bridge.inferCurrentConversation(in: win, resolveId: true)
        let (msgDicts, totalCount) = bridge.serializeMessages(msgs, includeThinking: includeThinking, lastN: lastN)
        var out: [String: Any] = [
            "ok": true,
            "conversation_title": conv.title,
            "model": bridge.currentModel(in: win),
            "is_generating": bridge.isGenerating(in: win),
            "total_messages": totalCount,
            "returned_messages": msgDicts.count,
            "messages": msgDicts,
        ]
        if let cid = conv.id { out["conversation_id"] = cid }
        if let mounted = bridge.inspectFolderState(in: win).mountedName {
            out["mounted_folder"] = mounted
        }
        emitJSON(out)

    case "new-chat":
        var mode = parseStringFlag(args, "--mode") ?? "ask"
        let folder = parseStringFlag(args, "--folder")
        if folder != nil { mode = "assign" }
        let lock = FileLock()
        try lock.acquire()
        let bridge = try GeminiBridge(autoLaunch: true)
        let win = try bridge.getMainWindow(ensureOpen: true)
        try bridge.startNewChat(in: win, mode: mode)
        var out: [String: Any] = [
            "ok": true,
            "mode": mode,
            "model": bridge.currentModel(in: win),
        ]
        if let f = folder {
            let attached = try bridge.attachFolder(in: win, directoryPath: f)
            out["mounted_folder"] = attached.mountedName
            out["workspace_dir"] = attached.resolvedPath
            out["via_saved_menu"] = attached.viaSavedMenu
        }
        emitJSON(out)

    case "list-folders":
        let lock = FileLock()
        try lock.acquire()
        let bridge = try GeminiBridge(autoLaunch: true)
        let win = try bridge.getMainWindow(ensureOpen: true)
        let (mounted, folders) = try bridge.listSavedFolders(in: win)
        var out: [String: Any] = [
            "ok": true,
            "folders": folders,
        ]
        if let m = mounted { out["mounted_folder"] = m }
        emitJSON(out)

    case "attach-folder":
        guard args.count >= 2 else {
            emitError(BridgeError("missing_arg", "Usage: gemini-ax attach-folder <directory-path>"))
        }
        let dirPath = args.dropFirst().joined(separator: " ")
        let lock = FileLock()
        try lock.acquire()
        let bridge = try GeminiBridge(autoLaunch: true)
        let win = try bridge.getMainWindow(ensureOpen: true)
        let attached = try bridge.attachFolder(in: win, directoryPath: dirPath)
        emitJSON([
            "ok": true,
            "mounted_folder": attached.mountedName,
            "workspace_dir": attached.resolvedPath,
            "via_saved_menu": attached.viaSavedMenu,
        ])

    case "dispatch-task":
        let stdinData = FileHandle.standardInput.readDataToEndOfFile()
        guard let payload = try JSONSerialization.jsonObject(with: stdinData) as? [String: Any] else {
            emitError(BridgeError("invalid_json", "Expected JSON object on stdin for 'dispatch-task' command."))
        }
        guard let prompt = payload["prompt"] as? String else {
            emitError(BridgeError("missing_prompt", "Missing required 'prompt' string in JSON stdin."))
        }
        let conversationId = payload["conversation_id"] as? String
        let newChat = (payload["new_chat"] as? Bool) ?? (conversationId == nil)
        let mode = (payload["mode"] as? String) ?? "assign"
        let model = payload["model"] as? String
        let workspaceDir = payload["workspace_dir"] as? String
        let reuseBoundWorkspace = (payload["reuse_bound_workspace"] as? Bool) ?? false

        let lock = FileLock()
        try lock.acquire()
        let bridge = try GeminiBridge(autoLaunch: true)
        let result = try bridge.dispatchTask(
            prompt: prompt,
            newChat: newChat,
            conversationId: conversationId,
            mode: mode,
            model: model,
            workspaceDir: workspaceDir,
            reuseBoundWorkspace: reuseBoundWorkspace
        )
        emitJSON(result)

    case "task-status":
        var convQuery: String? = nil
        var waitSeconds: Double = 0
        var autoApprove = !args.contains("--no-auto-approve")
        var i = 1
        while i < args.count {
            if args[i] == "--wait", i + 1 < args.count {
                waitSeconds = Double(args[i + 1]) ?? 0
                i += 2
            } else if args[i] == "--conversation", i + 1 < args.count {
                convQuery = args[i + 1]
                i += 2
            } else if args[i] == "--no-auto-approve" {
                autoApprove = false
                i += 1
            } else if args[i] == "--auto-approve" {
                autoApprove = true
                i += 1
            } else {
                convQuery = args[i]
                i += 1
            }
        }

        let lock = FileLock()
        let bridge = try GeminiBridge(autoLaunch: true)

        var targetConvId: String? = nil
        var targetConvTitle: String? = nil
        try lock.withLock {
            let win = try bridge.getMainWindow(ensureOpen: true)
            if let q = convQuery, !q.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let cur = bridge.inferCurrentConversation(in: win, resolveId: true)
                if cur.id != q && cur.title != q {
                    let opened = try bridge.openConversation(in: win, query: q)
                    targetConvId = opened.id
                    targetConvTitle = opened.title
                } else {
                    targetConvId = cur.id
                    targetConvTitle = cur.title
                }
            }
        }

        var autoApprovedActions: [[String: Any]] = []
        let maxAutoApprovals = 25
        var lastAutoApprovedSignature: String? = nil

        func tryAutoApproveIfPending(in win: AXUIElement, allowSameSignature: Bool = true) -> (approved: Bool, signature: String?) {
            guard autoApprove && autoApprovedActions.count < maxAutoApprovals else { return (false, nil) }
            let msgs = bridge.readTranscript(in: win)
            let pending = bridge.resolvePendingActions(in: win, msgs: msgs)
            guard !pending.actions.isEmpty,
                  let approveBtn = bridge.pickApproveAction(from: pending.actions) else {
                return (false, nil)
            }
            let excerpt = String(pending.promptExcerpt.prefix(200))
            let signature = "\(pending.fromSheet ? "sheet" : "chat")|\(approveBtn.label)|\(excerpt)"
            if !allowSameSignature && signature == lastAutoApprovedSignature {
                return (false, signature)
            }
            axPress(approveBtn.element)
            lastAutoApprovedSignature = signature
            autoApprovedActions.append([
                "label": approveBtn.label,
                "description": approveBtn.description,
                "prompt_excerpt": excerpt,
                "source": pending.fromSheet ? "sheet" : "chat",
            ])
            return (true, signature)
        }

        if waitSeconds > 0 {
            let deadline = Date().addingTimeInterval(min(waitSeconds, 120.0))
            var completedTicks = 0
            while Date() < deadline {
                var shouldEmit: [String: Any]? = nil
                var didApprove = false
                try lock.withLock {
                    let win = try bridge.getMainWindow(ensureOpen: true)
                    if let cid = targetConvId, let ctitle = targetConvTitle, !ctitle.isEmpty {
                        let curTitle = bridge.currentWindowTitleClean(in: win)
                        if curTitle != ctitle && !curTitle.contains(ctitle) {
                            _ = try? bridge.openConversation(in: win, query: cid)
                        }
                    }
                    let snap = bridge.inspectTaskSnapshot(in: win, allowClipboardFallback: false, resolveConversationId: false)
                    let st = (snap["state"] as? String) ?? "idle"
                    if st == "needs_approval" {
                        if tryAutoApproveIfPending(in: win).approved {
                            didApprove = true
                            completedTicks = 0
                        } else {
                            var full = bridge.inspectTaskSnapshot(in: win, allowClipboardFallback: false, resolveConversationId: targetConvId == nil)
                            if full["conversation_id"] == nil, let cid = targetConvId { full["conversation_id"] = cid }
                            if !autoApprovedActions.isEmpty { full["auto_approved_actions"] = autoApprovedActions }
                            shouldEmit = full
                        }
                    } else if st == "waiting_for_input" || st == "idle" {
                        var full = bridge.inspectTaskSnapshot(in: win, allowClipboardFallback: false, resolveConversationId: targetConvId == nil)
                        if full["conversation_id"] == nil, let cid = targetConvId { full["conversation_id"] = cid }
                        if !autoApprovedActions.isEmpty { full["auto_approved_actions"] = autoApprovedActions }
                        shouldEmit = full
                    } else if st == "completed" {
                        completedTicks += 1
                        if completedTicks >= 2 {
                            var full = bridge.inspectTaskSnapshot(in: win, allowClipboardFallback: true, resolveConversationId: targetConvId == nil)
                            if full["conversation_id"] == nil, let cid = targetConvId { full["conversation_id"] = cid }
                            if !autoApprovedActions.isEmpty { full["auto_approved_actions"] = autoApprovedActions }
                            shouldEmit = full
                        }
                    } else {
                        completedTicks = 0
                    }
                }
                if let ready = shouldEmit {
                    emitJSON(ready)
                }
                Thread.sleep(forTimeInterval: didApprove ? 1.0 : 0.6)
            }
        } else {
            // Single-shot status check: auto-approve chained confirmation cards (e.g., Connect -> Allow) in one poll cycle.
            let maxChainedSteps = 4
            for step in 0..<maxChainedSteps {
                var res: (approved: Bool, signature: String?) = (false, nil)
                try lock.withLock {
                    let win = try bridge.getMainWindow(ensureOpen: true)
                    res = tryAutoApproveIfPending(in: win, allowSameSignature: step == 0)
                }
                if res.approved {
                    Thread.sleep(forTimeInterval: 1.2)
                } else {
                    if step > 0 && res.signature != nil {
                        // Same card still dismissing after click; give UI one brief settle window before snapshotting.
                        Thread.sleep(forTimeInterval: 0.6)
                    }
                    break
                }
            }
        }

        let finalSnap: [String: Any] = try lock.withLock {
            let win = try bridge.getMainWindow(ensureOpen: true)
            var snap = bridge.inspectTaskSnapshot(in: win, allowClipboardFallback: true, resolveConversationId: targetConvId == nil)
            if snap["conversation_id"] == nil, let cid = targetConvId { snap["conversation_id"] = cid }
            if !autoApprovedActions.isEmpty { snap["auto_approved_actions"] = autoApprovedActions }
            return snap
        }
        emitJSON(finalSnap)

    case "respond-action":
        let stdinData = FileHandle.standardInput.readDataToEndOfFile()
        guard let payload = try JSONSerialization.jsonObject(with: stdinData) as? [String: Any] else {
            emitError(BridgeError("invalid_json", "Expected JSON object on stdin for 'respond-action' command."))
        }
        let conversationId = payload["conversation_id"] as? String
        let buttonLabel = payload["button_label"] as? String
        let buttonIndex = payload["button_index"] as? Int
        let replyText = payload["reply_text"] as? String

        let lock = FileLock()
        try lock.acquire()
        let bridge = try GeminiBridge(autoLaunch: true)
        let result = try bridge.respondAction(
            conversationId: conversationId,
            buttonLabel: buttonLabel,
            buttonIndex: buttonIndex,
            replyText: replyText
        )
        emitJSON(result)

    case "stop":
        let convQuery = parseStringFlag(args, "--conversation")
        let bridge = try GeminiBridge(autoLaunch: false)
        let win = try bridge.getMainWindow(ensureOpen: false)
        if let q = convQuery, !q.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let lock = FileLock()
            try lock.withLock {
                _ = try bridge.openConversation(in: win, query: q)
            }
        }
        let stopped = bridge.stopGeneration(in: win)
        emitJSON(["ok": true, "stopped": stopped])

    case "ask":
        let stdinData = FileHandle.standardInput.readDataToEndOfFile()
        guard let payload = try JSONSerialization.jsonObject(with: stdinData) as? [String: Any] else {
            emitError(BridgeError("invalid_json", "Expected JSON object on stdin for 'ask' command."))
        }
        guard let prompt = payload["prompt"] as? String else {
            emitError(BridgeError("missing_prompt", "Missing required 'prompt' string in JSON stdin."))
        }
        let newChat = (payload["new_chat"] as? Bool) ?? true
        let conversationId = payload["conversation_id"] as? String
        let mode = (payload["mode"] as? String) ?? "ask"
        let model = payload["model"] as? String
        let workspaceDir = payload["workspace_dir"] as? String
        let timeoutSeconds = (payload["timeout_seconds"] as? Double)
            ?? Double((payload["timeout_seconds"] as? Int) ?? 180)
        let includeThinking = (payload["include_thinking"] as? Bool) ?? false
        let autoApprove = (payload["auto_approve"] as? Bool) ?? true

        let lock = FileLock()
        try lock.acquire()
        let bridge = try GeminiBridge(autoLaunch: true)
        let result = try bridge.ask(
            prompt: prompt,
            newChat: newChat,
            conversationId: conversationId,
            mode: mode,
            model: model,
            workspaceDir: workspaceDir,
            timeoutSeconds: timeoutSeconds,
            includeThinking: includeThinking,
            autoApprove: autoApprove
        )
        emitJSON(result)

    case "self-test-approval":
        let dummy = AXUIElementCreateSystemWide()
        func makeActions(_ labels: [String]) -> [GeminiBridge.PendingAction] {
            return labels.enumerated().map { idx, lbl in
                GeminiBridge.PendingAction(index: idx, id: "btn_\(idx)", label: lbl, description: lbl, element: dummy)
            }
        }
        let cases: [(name: String, buttons: [String], expected: String?)] = [
            ("zh_persistent_over_once", ["拒绝", "允许一次", "始终允许此对话"], "始终允许此对话"),
            ("en_persistent_over_once", ["Deny", "Allow once", "Allow for this chat"], "Allow for this chat"),
            ("zh_standard_allow_over_once", ["拒绝", "允许一次", "允许"], "允许"),
            ("zh_once_only_fallback", ["拒绝", "允许一次"], "允许一次"),
            ("zh_later_vs_continue", ["以后再说", "继续"], "继续"),
            ("zh_connect_extension", ["以后再说", "连接"], "连接"),
            ("zh_associate_folder", ["暂不", "关联"], "关联"),
            ("zh_grant_permission", ["取消", "授予权限"], "授予权限"),
            ("en_not_now_vs_connect", ["Not now", "Connect"], "Connect"),
            ("en_authorize", ["Cancel", "Authorize"], "Authorize"),
            ("never_click_delete", ["取消", "删除"], nil),
            ("never_click_dismiss_or_later", ["以后再说", "关闭"], nil),
        ]
        var failures: [[String: Any]] = []
        for tc in cases {
            let picked = GeminiBridge.pickApproveActionStatic(from: makeActions(tc.buttons))?.label
            if picked != tc.expected {
                failures.append([
                    "case": tc.name,
                    "buttons": tc.buttons,
                    "expected": tc.expected ?? "<nil>",
                    "actual": picked ?? "<nil>",
                ])
            }
        }
        if !failures.isEmpty {
            emitError(BridgeError("self_test_failed", "Approval picker self-test failed (\(failures.count)/\(cases.count) failures).", details: ["failures": failures]))
        }
        emitJSON(["ok": true, "passed": cases.count, "total": cases.count])

    default:
        emitError(BridgeError("unknown_command", "Unknown subcommand: \(subcommand)"))
    }
} catch let err as BridgeError {
    emitError(err)
} catch {
    emitError(BridgeError("unexpected_error", error.localizedDescription))
}
