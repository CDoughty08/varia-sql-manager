using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

const int Servers = 1000;
const string LibraryFile = "libcrypto.3.dylib", ExpectedVersion = "3.5.10", ExpectedFolder = "/var/empty/varia";
const int NotLoaded = 3;
if (args is ["load", var file])
{
    try { NativeLibrary.Load(file); return 0; }
    catch (DllNotFoundException error) { Console.WriteLine(error.Message); return NotLoaded; }
}

var cases = new List<object>();
void Case(string name, bool passed, string? detail = null) => cases.Add(new { name, passed, detail });

string system = Variable("VARIA_PROOF_SYSTEM"), other = system == "mac" ? "windows" : "mac", files = Variable("VARIA_PROOF_FILES"), own = Variable("VARIA_PROOF_OUT");
string library = Path.GetFullPath(args[0] == "make" ? Path.Combine(own, LibraryFile) : Path.Combine(files, "1", "mac", LibraryFile));
string[] before = system == "mac" ? OpenSslMethods.LoadedCopies : [];
IMethods methods = system == "mac" ? new OpenSslMethods(library) : new DotNetMethods();
Console.WriteLine($"{RuntimeInformation.OSDescription}, {RuntimeInformation.ProcessArchitecture}, {Environment.ProcessorCount} processors, {GC.GetGCMemoryInfo().TotalAvailableMemoryBytes >> 20} MB memory, {RuntimeInformation.FrameworkDescription}");
if (system == "mac") Console.WriteLine(Output("/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"));
else Console.WriteLine(Output("reg", "query", @"HKLM\HARDWARE\DESCRIPTION\System\CentralProcessor\0", "/v", "ProcessorNameString").Split("REG_SZ")[^1].Trim());
Console.WriteLine($".NET's own ML-KEM: {(MLKem.IsSupported ? "yes" : "no")}, ML-DSA: {(MLDsa.IsSupported ? "yes" : "no")}. Used here: {(system == "mac" ? "OpenSSL" : ".NET")}");

switch (args[0])
{
    case "make":
        var made = Enumerable.Range(0, Servers).Select(index => SignedKey.Make(methods, $"{system}-{index}")).ToArray();
        Write("keys.json", made.Select(one => one.Key));
        // Only for this proof: a real private key never leaves its machine. These were made for this run and protect nothing.
        Write("private-test-keys.json", made.Select(one => one.Private));
        Case($"{Servers} servers have different keys", made.Select(one => Convert.ToHexString(one.Key.EncryptionKey)).Distinct().Count() == Servers);
        break;
    case "encrypt":
        Encrypt(Read<SignedKey[]>($"1/{other}/keys.json"));
        break;
    case "open":
        Open(Read<byte[][]>($"1/{system}/private-test-keys.json"), Read<SentPassword[]>($"2/{other}/passwords.json"));
        break;
    default:
        throw new ArgumentException($"Unknown part {args[0]}.");
}
// Last, so that it also sees what was loaded by then.
if (system == "mac") CheckLibrary();
File.WriteAllText(Variable("VARIA_PROOF_CASES"), JsonSerializer.Serialize(cases));
return 0;

void Encrypt(SignedKey[] keys)
{
    var sent = new List<SentPassword>();
    var times = new List<double>();
    foreach (var (index, key) in keys.Index())
    {
        long start = Stopwatch.GetTimestamp();
        if (IsRefused(() => sent.Add(SentPassword.Encrypt(methods, key, Password(other, index))))) continue;
        times.Add(Stopwatch.GetElapsedTime(start).TotalMilliseconds);
    }
    Write("passwords.json", sent);
    Case($"{Servers} signed keys of the other side are accepted", sent.Count == Servers && keys.Index().All(one => one.Item.Server == $"{other}-{one.Index}"), $"{sent.Count} of {keys.Length}");
    PrintTimes("Check the key and encrypt one password", times);

    var first = keys[0];
    void Try(SignedKey key) => SentPassword.Encrypt(methods, key, "made up");
    EveryByte("the encryption key", first.EncryptionKey, bytes => Try(first with { EncryptionKey = bytes }));
    EveryByte("the signature", first.Signature, bytes => Try(first with { Signature = bytes }));
    EveryByte("the signing key", first.SigningKey, bytes => Try(first with { SigningKey = bytes }));
    Case("a key under the name of another server is refused", IsRefused(() => Try(first with { Server = keys[1].Server })));
    Case("the signature of another server is refused", IsRefused(() => Try(first with { Signature = keys[1].Signature })));
    var forSomethingElse = SignedKey.Make(methods, "made here", Encoding.UTF8.GetBytes("Varia: release")).Key;
    Case("a signature made for something else is refused", IsRefused(() => Try(forSomethingElse)));
}

void Open(byte[][] privateKeys, SentPassword[] sent)
{
    int right = 0;
    var times = new List<double>();
    foreach (var (index, password) in sent.Index())
    {
        long start = Stopwatch.GetTimestamp();
        string text = "";
        if (IsRefused(() => text = password.Open(methods, privateKeys[index]))) continue;
        times.Add(Stopwatch.GetElapsedTime(start).TotalMilliseconds);
        // Both sides work out the made-up password by themselves, so nobody has to send it in clear.
        if (text == Password(system, index)) right++;
    }
    Case($"{Servers} passwords of the other side open", right == Servers, $"{right} of {sent.Length}");
    PrintTimes("Open one password", times);

    // One with a long text.
    var one = sent.MaxBy(password => password.Text.Length)!;
    int place = Array.IndexOf(sent, one);
    void Try(SentPassword password) => password.Open(methods, privateKeys[place]);
    EveryByte("the ML-KEM part of a password", one.Ciphertext, bytes => Try(one with { Ciphertext = bytes }));
    EveryByte("the nonce of a password", one.Nonce, bytes => Try(one with { Nonce = bytes }));
    EveryByte("the tag of a password", one.Tag, bytes => Try(one with { Tag = bytes }));
    EveryByte("the text of a password", one.Text, bytes => Try(one with { Text = bytes }));
    Case("a password under the name of another server is refused", IsRefused(() => Try(one with { Server = "another" })));
    Case("a password for another server is refused", IsRefused(() => one.Open(methods, privateKeys[(place + 1) % Servers])));
}

void CheckLibrary()
{
    Case($"the loaded library is version {ExpectedVersion}", OpenSslMethods.Version == ExpectedVersion, OpenSslMethods.Version);
    // The machine may have the same version, so the version alone does not show which copy this is.
    Case("the loaded library was built with the settings folder of this proof", OpenSslMethods.SettingsFolder == $"OPENSSLDIR: \"{ExpectedFolder}\"", OpenSslMethods.SettingsFolder);
    string[] functions = OpenSslMethods.Functions, usedFiles = [.. functions.Select(OpenSslMethods.FileOf).Distinct()];
    Case("every called function is in this copy", functions.Length > 0 && usedFiles.Length == 1 && RealPath(usedFiles[0]) == RealPath(library), $"{functions.Length} functions in {string.Join(", ", usedFiles)}");
    // macOS itself loads its LibreSSL into the process, under another name. Any other copy would be a surprise.
    string[] added = [.. OpenSslMethods.LoadedCopies.Except(before)];
    Console.WriteLine($"Loaded before this copy: {(before.Length == 0 ? "no libcrypto" : string.Join(", ", before))}");
    Case("this copy is the only libcrypto that the program added", added.Length == 1 && RealPath(added[0]) == RealPath(library), string.Join(", ", added));
    foreach (string found in (string[])["/opt/homebrew/opt/openssl@3/bin/openssl", "/usr/bin/openssl"]) if (File.Exists(found)) Console.WriteLine($"Already on this machine: {found}, {Output(found, "version")}");
    if (args[0] != "make") return;

    // Which step loading needs: the build signs the file by itself, and without that macOS does not load it.
    string unsigned = Path.Combine(Path.GetTempPath(), $"varia-unsigned-{Environment.ProcessId}.dylib");
    try
    {
        File.Copy(library, unsigned);
        Output("/usr/bin/codesign", "--remove-signature", unsigned);
        var (withCode, _) = Run(Environment.ProcessPath!, "load", library);
        var (withoutCode, text) = Run(Environment.ProcessPath!, "load", unsigned);
        Case("macOS loads the file only with its signature", withCode == 0 && withoutCode == NotLoaded, $"with it exit code {withCode}, without it {withoutCode}");
        Console.WriteLine($"Without the signature: {text}");
    }
    finally { File.Delete(unsigned); }
}

/// Changes each byte in turn, in two ways, and also takes one away and adds one.
void EveryByte(string what, byte[] bytes, Action<byte[]> attempt)
{
    // Otherwise a mistake here that breaks everything would look like a good refusal.
    bool intact = !IsRefused(() => attempt(bytes));
    int accepted = 0;
    foreach (byte change in (byte[])[0x01, 0xff])
    {
        for (int index = 0; index < bytes.Length; index++)
        {
            byte[] changed = [.. bytes];
            changed[index] ^= change;
            if (!IsRefused(() => attempt(changed))) accepted++;
        }
    }
    if (!IsRefused(() => attempt(bytes[..^1]))) accepted++;
    if (!IsRefused(() => attempt([.. bytes, 0]))) accepted++;
    Case($"every changed byte in {what} is refused", intact && accepted == 0, $"{bytes.Length} bytes, {accepted} changes accepted, {(intact ? "accepted" : "refused")} unchanged");
}

// Any other error is a fault of the program and ends it.
static bool IsRefused(Action attempt)
{
    try { attempt(); return false; }
    catch (RefusedException) { return true; }
}

/// A made-up password of 1 to 100 characters, some of them with two, three or four bytes.
static string Password(string server, int index)
{
    string[] letters = ["a", "Z", "7", " ", "'", ";", "\"", "\\", "\u00fc", "\u00df", "\u20ac", "\u6f22", "\U0001f511"];
    var text = new StringBuilder();
    for (int part = 0; part <= index % 100; part++) text.Append(letters[SHA256.HashData(Encoding.UTF8.GetBytes($"{server}/{index}/{part}"))[0] % letters.Length]);
    return text.ToString();
}

static void PrintTimes(string what, List<double> times)
{
    if (times.Count == 0) return;
    var sorted = times.Order().ToArray();
    Console.WriteLine($"{what}: middle {sorted[sorted.Length / 2]:F3} ms, worst {sorted[^1]:F3} ms, the first {times[0]:F3} ms, of {times.Count}");
}

static string Variable(string name) => Environment.GetEnvironmentVariable(name) ?? throw new InvalidOperationException($"{name} is not set.");
static string RealPath(string path) => Output("/bin/realpath", path);
T Read<T>(string path) => JsonSerializer.Deserialize<T>(File.ReadAllBytes(Path.Combine(files, path)))!;
void Write<T>(string name, T value) => File.WriteAllBytes(Path.Combine(own, name), JsonSerializer.SerializeToUtf8Bytes(value));

static string Output(string program, params string[] arguments)
{
    var (code, text) = Run(program, arguments);
    return code == 0 ? text : throw new InvalidOperationException($"{program} ended with exit code {code}: {text}");
}

static (int Code, string Text) Run(string program, params string[] arguments)
{
    using var process = Process.Start(new ProcessStartInfo(program, arguments) { RedirectStandardOutput = true, RedirectStandardError = true })!;
    var errors = process.StandardError.ReadToEndAsync();
    string text = process.StandardOutput.ReadToEnd();
    process.WaitForExit();
    return (process.ExitCode, $"{text}{errors.Result}".Trim());
}
