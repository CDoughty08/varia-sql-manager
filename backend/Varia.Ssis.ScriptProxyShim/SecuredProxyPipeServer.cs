using System;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

namespace Varia.Ssis.ScriptProxyShim
{
    /// <summary>
    /// Creates Windows default-deny DACL secured <see cref="NamedPipeServerStream"/> instances for Tier B
    /// <c>net472</c> -&gt; modern <c>.NET</c> Script Proxy IPC.
    /// <para>
    /// Security invariants:
    /// - 256-bit CSPRNG pipe name (passed to child exclusively via env/stdin — NEVER CLI args).
    /// - <c>maxNumberOfServerInstances: 1</c>.
    /// - Protected DACL (<c>SetAccessRuleProtection(isProtected: true, preserveInheritance: false)</c>) with
    ///   ONLY an <c>Allow</c> ACE for <c>WindowsIdentity.GetCurrent().User</c> (<see cref="PipeAccessRights.FullControl"/>).
    /// - NEVER adds <c>Deny Everyone</c> (which outranks <c>Allow</c> in Win32 <c>AccessCheck</c> and locks out the owner).
    /// </para>
    /// </summary>
    public sealed class SecuredProxyPipeServer : IDisposable
    {
        public const string PipeNamePrefix = "varia-ssis-proxy-";
        public const int DefaultBufferBytes = 65_536;

        public string PipeName { get; }
        public NamedPipeServerStream Stream { get; }
        public PipeSecurity Security { get; }

        private SecuredProxyPipeServer(string pipeName, NamedPipeServerStream stream, PipeSecurity security)
        {
            PipeName = pipeName;
            Stream = stream;
            Security = security;
        }

        /// <summary>Generates a 256-bit CSPRNG local Named Pipe name.</summary>
        public static string GeneratePipeName()
        {
            var bytes = new byte[32];
            using (var rng = RandomNumberGenerator.Create())
            {
                rng.GetBytes(bytes);
            }
            var sb = new StringBuilder(PipeNamePrefix.Length + 64);
            sb.Append(PipeNamePrefix);
            for (var i = 0; i < bytes.Length; i++)
            {
                sb.Append(bytes[i].ToString("x2"));
            }
            return sb.ToString();
        }

        /// <summary>
        /// Builds a Windows default-deny <see cref="PipeSecurity"/> containing ONLY a single
        /// <see cref="AccessControlType.Allow"/> ACE for the current Windows user SID, with inheritance disabled.
        /// </summary>
        public static PipeSecurity CreateCurrentUserOnlyPipeSecurity()
        {
            using (var identity = WindowsIdentity.GetCurrent())
            {
                var currentUser = identity?.User
                    ?? throw new InvalidOperationException("Unable to resolve current Windows user SID for Named Pipe DACL.");

                var security = new PipeSecurity();
                // Default-deny: disable inheritance and strip inherited ACEs.
                // NEVER add Deny Everyone (in Win32 AccessCheck, explicit Deny outranks Allow and locks out the owner).
                security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
                security.AddAccessRule(new PipeAccessRule(
                    currentUser,
                    PipeAccessRights.FullControl,
                    AccessControlType.Allow));
                return security;
            }
        }

        /// <summary>Creates a new single-instance secured Named Pipe server with a CSPRNG name.</summary>
        public static SecuredProxyPipeServer Create(string? explicitPipeName = null, int bufferBytes = DefaultBufferBytes)
        {
            var pipeName = string.IsNullOrWhiteSpace(explicitPipeName) ? GeneratePipeName() : explicitPipeName!;
            var security = CreateCurrentUserOnlyPipeSecurity();
            var server = new NamedPipeServerStream(
                pipeName: pipeName,
                direction: PipeDirection.InOut,
                maxNumberOfServerInstances: 1,
                transmissionMode: PipeTransmissionMode.Byte,
                options: PipeOptions.Asynchronous,
                inBufferSize: bufferBytes,
                outBufferSize: bufferBytes,
                pipeSecurity: security);
            return new SecuredProxyPipeServer(pipeName, server, security);
        }

        public void Dispose()
        {
            Stream.Dispose();
        }
    }
}
