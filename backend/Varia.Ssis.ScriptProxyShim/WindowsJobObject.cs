using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Varia.Ssis.ScriptProxyShim
{
    /// <summary>
    /// Windows Job Object configured with <c>JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE</c> so killing
    /// <c>dtexec</c>, <c>ISServerExec</c>, or <c>Varia.SsisHost</c> terminates the out-of-process
    /// Tier B <c>.NET</c> script proxy child immediately with zero orphaned processes.
    /// </summary>
    public sealed class WindowsJobObject : IDisposable
    {
        private const uint JobObjectLimitKillOnJobClose = 0x00002000;
        private const int JobObjectExtendedLimitInformationClass = 9;

        private readonly SafeJobHandle _handle;
        private bool _disposed;

        public WindowsJobObject()
        {
            var raw = CreateJobObjectW(IntPtr.Zero, null);
            if (raw == IntPtr.Zero)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed.");
            }
            _handle = new SafeJobHandle(raw);

            var info = new JobObjectExtendedLimitInformation
            {
                BasicLimitInformation = new JobObjectBasicLimitInformation
                {
                    LimitFlags = JobObjectLimitKillOnJobClose,
                },
            };

            var length = Marshal.SizeOf(typeof(JobObjectExtendedLimitInformation));
            var ptr = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, ptr, fDeleteOld: false);
                if (!SetInformationJobObject(_handle, JobObjectExtendedLimitInformationClass, ptr, (uint)length))
                {
                    var err = Marshal.GetLastWin32Error();
                    _handle.Dispose();
                    throw new Win32Exception(err, "SetInformationJobObject(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) failed.");
                }
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
        }

        public bool IsClosed => _disposed || _handle.IsClosed || _handle.IsInvalid;

        /// <summary>Assigns <paramref name="process"/> to this Job Object so its lifetime is strictly bound to this handle.</summary>
        public void AssignProcess(Process process)
        {
            if (process == null) throw new ArgumentNullException(nameof(process));
            if (_disposed) throw new ObjectDisposedException(nameof(WindowsJobObject));

            if (!AssignProcessToJobObject(_handle, process.Handle))
            {
                var err = Marshal.GetLastWin32Error();
                if (process.HasExited)
                {
                    return;
                }
                throw new Win32Exception(err, $"AssignProcessToJobObject failed for PID {process.Id}.");
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            _handle.Dispose();
        }

        private sealed class SafeJobHandle : SafeHandleZeroOrMinusOneIsInvalid
        {
            internal SafeJobHandle(IntPtr preexistingHandle) : base(ownsHandle: true)
            {
                SetHandle(preexistingHandle);
            }

            protected override bool ReleaseHandle() => CloseHandle(handle);
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IoCounters
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JobObjectBasicLimitInformation
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JobObjectExtendedLimitInformation
        {
            public JobObjectBasicLimitInformation BasicLimitInformation;
            public IoCounters IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string? lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetInformationJobObject(
            SafeJobHandle hJob,
            int infoType,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool AssignProcessToJobObject(SafeJobHandle hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CloseHandle(IntPtr hObject);
    }
}
