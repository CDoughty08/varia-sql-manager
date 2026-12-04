using System;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Varia.SsisHost;

/// <summary>Dedicated [STAThread] WinForms message-pump thread isolated from the non-STA Protocol v2 I/O threads.</summary>
internal sealed class StaDispatcher : IDisposable
{
    private readonly Thread thread;
    private readonly ManualResetEventSlim ready = new(false);
    private readonly object gate = new();
    private Control? marshalControl;
    private ApplicationContext? appContext;
    private int managedThreadId;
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
    }

    public int ThreadId => Volatile.Read(ref managedThreadId);
    public bool IsReady => !Volatile.Read(ref disposed) && marshalControl is not null;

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
        try
        {
            target.BeginInvoke((Action)(() =>
            {
                if (cancellationToken.IsCancellationRequested)
                {
                    tcs.TrySetCanceled(cancellationToken);
                    return;
                }
                try { tcs.TrySetResult(action()); }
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
        Application.EnableVisualStyles();
        using var control = new Control();
        // Force creation of the underlying Win32 HWND on this STA thread so BeginInvoke always marshals cleanly.
        _ = control.Handle;
        using var context = new ApplicationContext();
        lock (gate)
        {
            marshalControl = control;
            appContext = context;
        }
        ready.Set();
        try
        {
            Application.Run(context);
        }
        finally
        {
            lock (gate)
            {
                marshalControl = null;
                appContext = null;
            }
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
}
