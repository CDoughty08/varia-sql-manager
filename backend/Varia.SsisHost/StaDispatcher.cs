using System;
using System.Runtime.ExceptionServices;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Varia.SsisHost;

/// <summary>Dedicated [STAThread] WinForms message-pump thread isolated from the non-STA Protocol v2 I/O threads.</summary>
internal sealed class StaDispatcher : IDisposable
{
    private static int visualStylesEnabled;
    private readonly Thread thread;
    private readonly ManualResetEventSlim ready = new(false);
    private readonly object gate = new();
    private Control? marshalControl;
    private ApplicationContext? appContext;
    private Exception? startupError;
    private int managedThreadId;
    private int nativeThreadId;
    private bool disposed;

    public StaDispatcher()
    {
        thread = new Thread(RunPump)
        {
            Name = "varia-ssishost-sta",
            IsBackground = true
        };
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        if (!ready.Wait(TimeSpan.FromSeconds(10)))
            throw new TimeoutException("STA WinForms dispatcher failed to initialize.");
        Exception? error;
        lock (gate) error = startupError;
        if (error is not null)
            ExceptionDispatchInfo.Capture(error).Throw();
    }

    public int ThreadId => Volatile.Read(ref managedThreadId);
    public uint NativeThreadId => unchecked((uint)Volatile.Read(ref nativeThreadId));

    public bool IsReady
    {
        get
        {
            lock (gate) return !disposed && marshalControl is not null && !marshalControl.IsDisposed;
        }
    }

    public Task<T> InvokeAsync<T>(Func<T> action, CancellationToken cancellationToken = default)
    {
        if (action is null) throw new ArgumentNullException(nameof(action));
        var tcs = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (cancellationToken.IsCancellationRequested)
        {
            tcs.TrySetCanceled(cancellationToken);
            return tcs.Task;
        }
        Control? target;
        lock (gate)
        {
            if (disposed || marshalControl is null || marshalControl.IsDisposed)
            {
                tcs.TrySetException(new ObjectDisposedException(nameof(StaDispatcher)));
                return tcs.Task;
            }
            target = marshalControl;
        }

        // H-47: Track Pending (0) -> Running (1) / CancelledBeforeStart (2).
        // Cancellation cancels immediately ONLY if the STA delegate has not started yet.
        // Once ShowDialog() or another STA action has started, InvokeAsync waits until it actually returns
        // so callers never release WinFormsModalTracker while the STA thread is still blocked in ShowDialog().
        const int StatePending = 0;
        const int StateRunning = 1;
        const int StateCancelledBeforeStart = 2;
        var state = StatePending;

        CancellationTokenRegistration registration = default;
        if (cancellationToken.CanBeCanceled)
        {
            registration = cancellationToken.Register(() =>
            {
                if (Interlocked.CompareExchange(ref state, StateCancelledBeforeStart, StatePending) == StatePending)
                {
                    tcs.TrySetCanceled(cancellationToken);
                }
            });
            _ = tcs.Task.ContinueWith(_ => registration.Dispose(), TaskScheduler.Default);
        }

        try
        {
            target.BeginInvoke((Action)(() =>
            {
                if (Interlocked.CompareExchange(ref state, StateRunning, StatePending) != StatePending)
                {
                    tcs.TrySetCanceled(cancellationToken);
                    return;
                }
                if (cancellationToken.IsCancellationRequested)
                {
                    tcs.TrySetCanceled(cancellationToken);
                    return;
                }
                try { tcs.TrySetResult(action()); }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { tcs.TrySetCanceled(cancellationToken); }
                catch (Exception error) { tcs.TrySetException(error); }
            }));
        }
        catch (Exception error) when (error is InvalidOperationException || error is ObjectDisposedException)
        {
            tcs.TrySetException(new ObjectDisposedException(nameof(StaDispatcher)));
        }
        return tcs.Task;
    }

    private void RunPump()
    {
        managedThreadId = Thread.CurrentThread.ManagedThreadId;
        Volatile.Write(ref nativeThreadId, unchecked((int)GetCurrentThreadId()));
        Control? control = null;
        ApplicationContext? context = null;
        try
        {
            if (Interlocked.Exchange(ref visualStylesEnabled, 1) == 0)
                Application.EnableVisualStyles();
            control = new Control();
            // Force creation of the underlying Win32 HWND on this STA thread so BeginInvoke always marshals cleanly.
            _ = control.Handle;
            context = new ApplicationContext();
            lock (gate)
            {
                marshalControl = control;
                appContext = context;
            }
            ready.Set();
            Application.Run(context);
        }
        catch (Exception error)
        {
            lock (gate) startupError = error;
            ready.Set();
        }
        finally
        {
            lock (gate)
            {
                marshalControl = null;
                appContext = null;
            }
            context?.Dispose();
            control?.Dispose();
        }
    }

    public void Dispose()
    {
        Control? target;
        ApplicationContext? context;
        lock (gate)
        {
            if (disposed) return;
            disposed = true;
            target = marshalControl;
            context = appContext;
        }
        if (target is not null && !target.IsDisposed)
        {
            try
            {
                target.BeginInvoke((Action)(() => context?.ExitThread()));
            }
            catch (Exception) { }
        }
        if (Thread.CurrentThread != thread)
            thread.Join(TimeSpan.FromSeconds(2));
        ready.Dispose();
    }

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();
}
