// macOS SSH_ASKPASS for the single paired RDK. No password arguments or web API.
import AppKit
import Security

let env = ProcessInfo.processInfo.environment
guard CommandLine.arguments.count == 2,
      let account = env["AQUA_RDK_ACCOUNT"], !account.isEmpty else { exit(1) }

let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "Aqua System · RDK X5 SSH",
    kSecAttrAccount as String: account,
    kSecAttrSynchronizable as String: false
]

func save(_ password: Data) -> OSStatus {
    var item = query
    item[kSecValueData as String] = password
    let status = SecItemAdd(item as CFDictionary, nil)
    if status != errSecDuplicateItem { return status }
    return SecItemUpdate(query as CFDictionary, [kSecValueData: password] as CFDictionary)
}

func savedPassword() -> Data? {
    var search = query
    search[kSecReturnData as String] = true
    var item: CFTypeRef?
    let status = SecItemCopyMatching(search as CFDictionary, &item)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = item as? Data else { exit(1) }
    return data
}

func prompt() -> (Data, Bool) {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let alert = NSAlert()
    alert.messageText = "Aqua System · 连接小车"
    let login = account.prefix { $0 != "|" }
    alert.informativeText = "请输入 \(login) 的板端登录密码。"
    let form = NSView(frame: NSRect(x: 0, y: 0, width: 310, height: 62))
    let input = NSSecureTextField(frame: NSRect(x: 0, y: 36, width: 310, height: 24))
    input.placeholderString = "板端登录密码"
    let remember = NSButton(checkboxWithTitle: "记住密码，保存到这台 Mac 的钥匙串", target: nil, action: nil)
    remember.sizeToFit()
    remember.state = .off
    form.addSubview(input)
    form.addSubview(remember)
    alert.accessoryView = form
    alert.addButton(withTitle: "连接")
    alert.addButton(withTitle: "取消").keyEquivalent = "\u{1b}"
    alert.window.initialFirstResponder = input
    app.activate(ignoringOtherApps: true)
    guard alert.runModal() == .alertFirstButtonReturn else { exit(1) }
    let data = Data(input.stringValue.utf8)
    input.stringValue = ""
    guard !data.isEmpty, data.count <= 1022, !data.contains(10), !data.contains(13) else { exit(1) }
    return (data, remember.state == .on)
}

// Only an opted-in new password enters this private kernel pipe. The server
// hands the read end to --save only after the authenticated remote shell starts.
func queueSave(_ data: Data) {
    guard let path = env["AQUA_RDK_PIPE"] else { exit(1) }
    let fd = open(path, O_WRONLY | O_NONBLOCK | O_NOFOLLOW)
    var info = stat()
    guard fd >= 0, fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFIFO,
          info.st_uid == getuid(), info.st_mode & 0o077 == 0 else { exit(1) }
    defer { close(fd) }
    let count = data.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
    guard count == data.count else { exit(1) }
}

let mode = CommandLine.arguments[1]
switch mode {
case "--forget":
    let status = SecItemDelete(query as CFDictionary)
    exit(status == errSecSuccess || status == errSecItemNotFound ? 0 : 1)
case "--save":
    let data = FileHandle.standardInput.readDataToEndOfFile()
    exit(!data.isEmpty && save(data) == errSecSuccess ? 0 : 1)
default:
    // Never print a credential to a terminal or answer a forwarded key/passphrase prompt.
    var path = [CChar](repeating: 0, count: 4096)
    let login = account.prefix { $0 != "|" }
    let user = login.prefix { $0 != "@" }
    // OpenSSH may substitute HostKeyAlias for the IP in its password prompt.
    let prompts = ["\(user)@aqua-rdk-x5's password:", "\(login)'s password:"]
    guard proc_pidpath(getppid(), &path, UInt32(path.count)) > 0,
          String(cString: path) == "/usr/bin/ssh", isatty(STDOUT_FILENO) == 0,
          prompts.contains(mode.trimmingCharacters(in: .whitespaces)) else { exit(1) }
    if env["AQUA_RDK_RETRY"] != "1", let data = savedPassword() {
        FileHandle.standardOutput.write(data)
    } else {
        let (data, remember) = prompt()
        if remember { queueSave(data) }
        FileHandle.standardOutput.write(data)
    }
    FileHandle.standardOutput.write(Data([10]))
}
