using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Varia.SsisHost.Protocol;

namespace Varia.SsisHost.WinForms;

internal readonly struct InteractiveDesktopStatus
{
    public InteractiveDesktopStatus(bool available, uint sessionId, bool isSession0, bool isLocked, string? desktopName, string? reason)
    {
        Available = available;
        SessionId = sessionId;
        IsSession0 = isSession0;
        IsLocked = isLocked;
        DesktopName = desktopName;
        Reason = reason;
    }

    public bool Available { get; }
    public uint SessionId { get; }
    public bool IsSession0 { get; }
    public bool IsLocked { get; }
    public string? DesktopName { get; }
    public string? Reason { get; }
}

internal interface IInteractiveDesktopProbe
{
    InteractiveDesktopStatus Probe();
}

/// <summary>
/// Fail-closed interactive desktop and Session 0 probe using ProcessIdToSessionId, WTSQuerySessionInformation
/// (connect state + session lock flags), and OpenInputDesktop so Tier 2A never emits black PrintWindow frames.
/// </summary>
internal sealed class WindowsInteractiveDesktopProbe : IInteractiveDesktopProbe
{
    public static readonly WindowsInteractiveDesktopProbe Instance = new();

    private const int WtsConnectStateClass = 8;
    private const int WtsSessionInfoExClass = 25;
    private const int WtsActive = 0;
    private const int WtsSessionStateLock = 0;
    private const uint DesktopReadObjects = 0x0001;
    private const int UoiName = 2;

    public InteractiveDesktopStatus Probe()
    {
        if (!ProcessIdToSessionId(GetCurrentProcessId(), out var sessionId) || sessionId == 0)
        {
            return new InteractiveDesktopStatus(
                available: false,
                sessionId: 0,
                isSession0: true,
                isLocked: false,
                desktopName: null,
                reason: "Remote WinForms streaming cannot run in Session 0 (Windows Service). Switch the remote host to User-Session mode or use Windows Server RDS RemoteApp.");
        }

        if (!Environment.UserInteractive)
        {
            return new InteractiveDesktopStatus(
                available: false,
                sessionId: sessionId,
                isSession0: false,
                isLocked: false,
                desktopName: null,
                reason: "Host process is not running in an interactive Windows user session.");
        }

        if (!TryReadConnectState(sessionId, out var connectState) || connectState != WtsActive)
        {
            return new InteractiveDesktopStatus(
                available: false,
                sessionId: sessionId,
                isSession0: false,
                isLocked: true,
                desktopName: null,
                reason: "The Windows host user session is disconnected or inactive. Unlock/connect the host desktop or use Windows Server RDS RemoteApp.");
        }

        if (TryReadSessionLocked(sessionId, out var isLocked) && isLocked)
        {
            return new InteractiveDesktopStatus(
                available: false,
                sessionId: sessionId,
                isSession0: false,
                isLocked: true,
                desktopName: null,
                reason: "The Windows host desktop is currently locked. Unlock the interactive host session before streaming native WinForms UI.");
        }

        var hDesktop = OpenInputDesktop(0, false, DesktopReadObjects);
        if (hDesktop == IntPtr.Zero)
        {
            return new InteractiveDesktopStatus(
                available: false,
                sessionId: sessionId,
                isSession0: false,
                isLocked: true,
                desktopName: null,
                reason: "Could not open the active interactive input desktop (desktop may be locked, UAC-secured, or in Session 0).");
        }

        try
        {
            var desktopName = TryGetDesktopName(hDesktop);
            if (!string.IsNullOrEmpty(desktopName)
                && !string.Equals(desktopName, "Default", StringComparison.OrdinalIgnoreCase))
            {
                return new InteractiveDesktopStatus(
                    available: false,
                    sessionId: sessionId,
                    isSession0: false,
                    isLocked: true,
                    desktopName: desktopName,
                    reason: $"Active input desktop is '{desktopName}' (locked or secure desktop) instead of the interactive Default desktop.");
            }

            return new InteractiveDesktopStatus(
                available: true,
                sessionId: sessionId,
                isSession0: false,
                isLocked: false,
                desktopName: desktopName ?? "Default",
                reason: null);
        }
        finally
        {
            CloseDesktop(hDesktop);
        }
    }

    private static bool TryReadConnectState(uint sessionId, out int connectState)
    {
        connectState = -1;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, WtsConnectStateClass, out var ptr, out var bytes)
            || ptr == IntPtr.Zero)
        {
            return false;
        }
        try
        {
            if (bytes < sizeof(int)) return false;
            connectState = Marshal.ReadInt32(ptr);
            return true;
        }
        finally
        {
            WTSFreeMemory(ptr);
        }
    }

    private static bool TryReadSessionLocked(uint sessionId, out bool isLocked)
    {
        isLocked = false;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, WtsSessionInfoExClass, out var ptr, out var bytes)
            || ptr == IntPtr.Zero)
        {
            return false;
        }
        try
        {
            // WTSINFOEXW starts with DWORD Level (offset 0), followed by WTSINFOEX_LEVEL1_W:
            // SessionId (4), SessionState (8), SessionFlags (12).
            // On Windows 7/2008 R2+, WTS_SESSIONSTATE_LOCK == 0 means locked, WTS_SESSIONSTATE_UNLOCK == 1 means unlocked.
            if (bytes < 16) return false;
            var level = Marshal.ReadInt32(ptr, 0);
            if (level != 1) return false;
            var sessionFlags = Marshal.ReadInt32(ptr, 12);
            isLocked = sessionFlags == WtsSessionStateLock;
            return true;
        }
        finally
        {
            WTSFreeMemory(ptr);
        }
    }

    private static string? TryGetDesktopName(IntPtr hDesktop)
    {
        var buffer = new byte[256];
        if (!GetUserObjectInformationW(hDesktop, UoiName, buffer, (uint)buffer.Length, out var needed) || needed < 2)
            return null;
        var len = (int)Math.Min(needed, (uint)buffer.Length);
        var text = Encoding.Unicode.GetString(buffer, 0, len);
        var nullIdx = text.IndexOf('\0');
        return nullIdx >= 0 ? text.Substring(0, nullIdx) : text;
    }

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentProcessId();

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ProcessIdToSessionId(uint dwProcessId, out uint pSessionId);

    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WTSQuerySessionInformationW(
        IntPtr hServer,
        uint sessionId,
        int wtsInfoClass,
        out IntPtr ppBuffer,
        out uint pBytesReturned);

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr pointer);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr OpenInputDesktop(uint dwFlags, [MarshalAs(UnmanagedType.Bool)] bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetUserObjectInformationW(
        IntPtr hObj,
        int nIndex,
        byte[] pvInfo,
        uint nLength,
        out uint lpnLengthNeeded);
}

internal readonly struct MappedWindowPoint
{
    public MappedWindowPoint(int screenX, int screenY, int clientX, int clientY, double effectiveScale)
    {
        ScreenX = screenX;
        ScreenY = screenY;
        ClientX = clientX;
        ClientY = clientY;
        EffectiveScale = effectiveScale;
    }

    public int ScreenX { get; }
    public int ScreenY { get; }
    public int ClientX { get; }
    public int ClientY { get; }
    public double EffectiveScale { get; }
}

/// <summary>
/// Normalizes remote canvas coordinates into Windows multi-monitor virtual screen coordinates (including
/// negative coordinates on monitors left/above primary) and per-window GetDpiForWindow DPI scaling.
/// </summary>
internal static class RemoteWinFormsCoordinateMapper
{
    public const int StandardDpi = 96;

    public static double ScaleForDpi(int dpi)
    {
        var clamped = Math.Max(48, Math.Min(480, dpi <= 0 ? StandardDpi : dpi));
        return clamped / (double)StandardDpi;
    }

    public static MappedWindowPoint MapToWindow(
        double canvasX,
        double canvasY,
        int windowOriginX,
        int windowOriginY,
        int windowWidth,
        int windowHeight,
        int hostDpi,
        double clientDpiScale = 1.0)
    {
        // H2: Captured frames are already in host physical Win32 pixel space (GetWindowRect width x height),
        // and RemoteWinFormsModal normalizes pointer events directly into [0..session.width, 0..session.height].
        // Map 1:1 into host window physical coordinates without re-multiplying by hostScale / clientDpiScale!
        _ = clientDpiScale;
        var hostScale = ScaleForDpi(hostDpi);

        var maxW = Math.Max(1, windowWidth);
        var maxH = Math.Max(1, windowHeight);

        var safeX = double.IsNaN(canvasX) || double.IsInfinity(canvasX) ? 0.0 : canvasX;
        var safeY = double.IsNaN(canvasY) || double.IsInfinity(canvasY) ? 0.0 : canvasY;

        var localX = (int)Math.Round(safeX, MidpointRounding.AwayFromZero);
        var localY = (int)Math.Round(safeY, MidpointRounding.AwayFromZero);
        localX = Math.Max(0, Math.Min(maxW - 1, localX));
        localY = Math.Max(0, Math.Min(maxH - 1, localY));

        // Preserve signed virtual coordinates cleanly (monitors to the left/above primary have negative X/Y).
        var screenX = unchecked(windowOriginX + localX);
        var screenY = unchecked(windowOriginY + localY);

        return new MappedWindowPoint(screenX, screenY, localX, localY, hostScale);
    }

    public static IntPtr PackLParam(int x, int y)
    {
        // Win32 MAKELPARAM packs signed 16-bit coordinates into low/high words (negative coords sign-preserved).
        var lo = (ushort)(short)Math.Max(short.MinValue, Math.Min(short.MaxValue, x));
        var hi = (ushort)(short)Math.Max(short.MinValue, Math.Min(short.MaxValue, y));
        return new IntPtr((hi << 16) | lo);
    }
}

internal sealed class EncodedTile
{
    public EncodedTile(int x, int y, int width, int height, string format, string dataBase64)
    {
        X = x;
        Y = y;
        Width = width;
        Height = height;
        Format = format;
        DataBase64 = dataBase64;
    }

    public int X { get; }
    public int Y { get; }
    public int Width { get; }
    public int Height { get; }
    public string Format { get; }
    public string DataBase64 { get; }

    public Dictionary<string, object?> ToWireMap() => new(StringComparer.Ordinal)
    {
        ["x"] = (long)X,
        ["y"] = (long)Y,
        ["width"] = (long)Width,
        ["height"] = (long)Height,
        ["format"] = Format,
        ["dataBase64"] = DataBase64
    };
}

/// <summary>
/// Dirty-rect GDI+ PNG tile encoder (with JPEG fallback & recursive quadrant splitting for dense sub-regions)
/// strictly enforcing <= 192 KiB per serialized Protocol v2 MsgPack EventBody (well under Frames.cs 256 KiB cap).
/// </summary>
internal sealed class RemoteWinFormsTileEncoder
{
    public const int MaxEventBodyBytes = 192 * 1024;
    public const int DefaultTileSize = 256;
    private const int MinSubdivideSize = 32;
    private const int EventEnvelopeReserveBytes = 2048;

    private static readonly ImageCodecInfo? JpegCodec = FindCodec(ImageFormat.Jpeg);
    private int[]? previousPixels;
    private int[]? scratchPixels;
    private int previousWidth;
    private int previousHeight;

    private static void ZeroPixels(int[] buffer)
    {
        Array.Clear(buffer, 0, buffer.Length);
        Thread.MemoryBarrier();
    }

    public void Reset()
    {
        if (previousPixels is not null)
        {
            ZeroPixels(previousPixels);
            previousPixels = null;
        }
        if (scratchPixels is not null)
        {
            ZeroPixels(scratchPixels);
            scratchPixels = null;
        }
        previousWidth = 0;
        previousHeight = 0;
    }

    public IReadOnlyList<Dictionary<string, object?>> EncodeFrameEvents(
        Bitmap bitmap,
        string sessionId,
        ref long seq,
        int dpi,
        int virtualOriginX,
        int virtualOriginY,
        bool forceFullFrame = false,
        int tileSize = DefaultTileSize,
        int maxEventBytes = MaxEventBodyBytes)
    {
        if (bitmap is null) throw new ArgumentNullException(nameof(bitmap));
        var effectiveCap = Math.Max(512, Math.Min(MaxEventBodyBytes, maxEventBytes));
        var width = bitmap.Width;
        var height = bitmap.Height;
        if (width <= 0 || height <= 0) return Array.Empty<Dictionary<string, object?>>();

        var requiredPixels = width * height;
        var expectedByteStride = width * 4;
        // P2-25: Reuse persistent 32-bit ARGB int[] pixel buffers across frames (0 per-frame 8 MiB heap allocations,
        // 4x fewer comparisons per scanline with JIT-inlined int[] access on net48).
        if (scratchPixels is null || scratchPixels.Length != requiredPixels)
        {
            if (scratchPixels is not null) ZeroPixels(scratchPixels);
            scratchPixels = new int[requiredPixels];
        }
        var currentPixels = scratchPixels;

        var rect = new Rectangle(0, 0, width, height);
        var data = bitmap.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try
        {
            if (data.Stride == expectedByteStride)
            {
                Marshal.Copy(data.Scan0, currentPixels, 0, requiredPixels);
            }
            else
            {
                for (var row = 0; row < height; row++)
                {
                    Marshal.Copy(IntPtr.Add(data.Scan0, row * data.Stride), currentPixels, row * width, width);
                }
            }
        }
        finally
        {
            bitmap.UnlockBits(data);
        }

        var hadMatchingPrev = previousPixels is not null
            && previousWidth == width
            && previousHeight == height
            && previousPixels.Length == requiredPixels;
        var isFullFrame = forceFullFrame || !hadMatchingPrev;

        var dirtyRects = new List<Rectangle>();
        var step = Math.Max(MinSubdivideSize, Math.Min(512, tileSize));
        for (var y = 0; y < height; y += step)
        {
            var th = Math.Min(step, height - y);
            for (var x = 0; x < width; x += step)
            {
                var tw = Math.Min(step, width - x);
                if (isFullFrame || HasTileChanged(previousPixels!, currentPixels, width, x, y, tw, th))
                {
                    dirtyRects.Add(new Rectangle(x, y, tw, th));
                }
            }
        }

        if (dirtyRects.Count == 0)
        {
            // No pixel changes; keep previousPixels intact and zero sensitive scratch buffer.
            ZeroPixels(currentPixels);
            return Array.Empty<Dictionary<string, object?>>();
        }

        var maxSingleTilePayloadBytes = Math.Max(512, effectiveCap - EventEnvelopeReserveBytes);
        var encodedTiles = new List<EncodedTile>(dirtyRects.Count);
        for (var i = 0; i < dirtyRects.Count; i++)
        {
            EncodeRegionRecursive(bitmap, dirtyRects[i], maxSingleTilePayloadBytes, encodedTiles);
        }

        var droppedRects = new List<Rectangle>();
        var events = PackTilesIntoBoundedEvents(
            encodedTiles,
            sessionId,
            ref seq,
            isFullFrame,
            width,
            height,
            dpi,
            virtualOriginX,
            virtualOriginY,
            effectiveCap,
            droppedRects);

        // P2-25: If any oversized single tile was dropped, preserve its previous pixels (or mark dirty on
        // full frame) BEFORE promoting currentPixels -> previousPixels so dropped regions are NEVER left stale!
        if (droppedRects.Count > 0)
        {
            for (var i = 0; i < droppedRects.Count; i++)
            {
                var dr = droppedRects[i];
                if (hadMatchingPrev && previousPixels is not null)
                {
                    RestoreRectPixels(previousPixels, currentPixels, width, dr);
                }
                else
                {
                    var offset = dr.Y * width + dr.X;
                    if (offset >= 0 && offset < currentPixels.Length)
                        currentPixels[offset] ^= unchecked((int)0x00FFFFFF);
                }
            }
        }

        // Swap previousPixels <-> scratchPixels (zeroing old previousPixels) to avoid per-frame allocations.
        var oldPrev = previousPixels;
        previousPixels = currentPixels;
        previousWidth = width;
        previousHeight = height;
        if (oldPrev is not null)
        {
            ZeroPixels(oldPrev);
            scratchPixels = oldPrev.Length == requiredPixels ? oldPrev : null;
        }
        else
        {
            scratchPixels = null;
        }

        return events;
    }

    internal static int MeasureMsgPackSize(object value)
    {
        using var writer = new MsgPackWriter(256, sensitive: true);
        writer.WriteValue(value, depth: 0);
        return writer.Length;
    }

    private static void RestoreRectPixels(int[] src, int[] dst, int pixelStride, Rectangle rect)
    {
        for (var row = 0; row < rect.Height; row++)
        {
            var offset = (rect.Y + row) * pixelStride + rect.X;
            if (offset < 0 || offset + rect.Width > dst.Length || offset + rect.Width > src.Length) continue;
            Array.Copy(src, offset, dst, offset, rect.Width);
        }
    }

    private static bool HasTileChanged(int[] prev, int[] curr, int pixelStride, int x, int y, int width, int height)
    {
        for (var row = 0; row < height; row++)
        {
            var offset = (y + row) * pixelStride + x;
            var i = 0;
            var limit4 = width - 3;
            for (; i < limit4; i += 4)
            {
                var p = offset + i;
                if (((prev[p] ^ curr[p]) | (prev[p + 1] ^ curr[p + 1]) | (prev[p + 2] ^ curr[p + 2]) | (prev[p + 3] ^ curr[p + 3])) != 0)
                    return true;
            }
            for (; i < width; i++)
            {
                if (prev[offset + i] != curr[offset + i])
                    return true;
            }
        }
        return false;
    }

    private static void EncodeRegionRecursive(Bitmap source, Rectangle region, int maxWireTileBytes, List<EncodedTile> output)
    {
        // Account for base64 expansion (~4/3) + tile metadata overhead (~128 bytes).
        var maxRawBytes = Math.Max(1024, ((maxWireTileBytes - 256) * 3) / 4);

        using var tileBmp = new Bitmap(region.Width, region.Height, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(tileBmp))
        {
            g.DrawImage(source, new Rectangle(0, 0, region.Width, region.Height), region, GraphicsUnit.Pixel);
        }

        var pngBytes = EncodePng(tileBmp);
        try
        {
            if (pngBytes.Length <= maxRawBytes)
            {
                output.Add(new EncodedTile(region.X, region.Y, region.Width, region.Height, "png", Convert.ToBase64String(pngBytes)));
                return;
            }
        }
        finally
        {
            SecureBuffer.Zero(pngBytes);
        }

        // Dense photographic sub-region: try GDI+ JPEG quality fallback (82 -> 65 -> 45).
        if (JpegCodec is not null)
        {
            var qualities = new long[] { 82L, 65L, 45L };
            for (var i = 0; i < qualities.Length; i++)
            {
                var jpgBytes = EncodeJpeg(tileBmp, qualities[i]);
                try
                {
                    if (jpgBytes.Length <= maxRawBytes)
                    {
                        output.Add(new EncodedTile(region.X, region.Y, region.Width, region.Height, "jpeg", Convert.ToBase64String(jpgBytes)));
                        return;
                    }
                }
                finally
                {
                    SecureBuffer.Zero(jpgBytes);
                }
            }
        }

        // Still over budget: subdivide recursively into quadrants if larger than minimum tile size.
        if (region.Width > MinSubdivideSize || region.Height > MinSubdivideSize)
        {
            var halfW = region.Width > MinSubdivideSize ? region.Width / 2 : region.Width;
            var halfH = region.Height > MinSubdivideSize ? region.Height / 2 : region.Height;
            var remW = region.Width - halfW;
            var remH = region.Height - halfH;

            EncodeRegionRecursive(source, new Rectangle(region.X, region.Y, halfW, halfH), maxWireTileBytes, output);
            if (remW > 0)
                EncodeRegionRecursive(source, new Rectangle(region.X + halfW, region.Y, remW, halfH), maxWireTileBytes, output);
            if (remH > 0)
                EncodeRegionRecursive(source, new Rectangle(region.X, region.Y + halfH, halfW, remH), maxWireTileBytes, output);
            if (remW > 0 && remH > 0)
                EncodeRegionRecursive(source, new Rectangle(region.X + halfW, region.Y + halfH, remW, remH), maxWireTileBytes, output);
            return;
        }

        // Final tiny fallback (<= 32x32): JPEG quality 35 or PNG is guaranteed tiny (< 4 KiB).
        var fallbackBytes = JpegCodec is not null ? EncodeJpeg(tileBmp, 35L) : EncodePng(tileBmp);
        try
        {
            var fmt = JpegCodec is not null ? "jpeg" : "png";
            output.Add(new EncodedTile(region.X, region.Y, region.Width, region.Height, fmt, Convert.ToBase64String(fallbackBytes)));
        }
        finally
        {
            SecureBuffer.Zero(fallbackBytes);
        }
    }

    private static IReadOnlyList<Dictionary<string, object?>> PackTilesIntoBoundedEvents(
        IReadOnlyList<EncodedTile> tiles,
        string sessionId,
        ref long seq,
        bool isFullFrame,
        int width,
        int height,
        int dpi,
        int virtualOriginX,
        int virtualOriginY,
        int maxEventBytes,
        List<Rectangle> droppedRects)
    {
        var events = new List<Dictionary<string, object?>>();
        var batch = new List<object?>();
        var batchNumber = 0;

        Dictionary<string, object?> BuildEnvelope(List<object?> batchTiles, long frameSeq, bool markFull) => new(StringComparer.Ordinal)
        {
            ["type"] = "winforms.frame",
            ["sessionId"] = sessionId,
            ["seq"] = frameSeq,
            ["fullFrame"] = markFull,
            ["width"] = (long)width,
            ["height"] = (long)height,
            ["dpi"] = (long)dpi,
            ["dpiScale"] = RemoteWinFormsCoordinateMapper.ScaleForDpi(dpi),
            ["virtualOriginX"] = (long)virtualOriginX,
            ["virtualOriginY"] = (long)virtualOriginY,
            ["tiles"] = batchTiles
        };

        var batchTiles = new List<EncodedTile>();

        // P2-25: Incremental O(T) MsgPack sizing — measure fixed envelope overhead once (+16 bytes margin for
        // seq varint growth and array16/array32 header), then measure each individual tile ONCE instead of
        // re-serializing the entire growing batch on every tile (O(T^2)).
        var baseEnvelopeBytes = MeasureMsgPackSize(BuildEnvelope(new List<object?>(), 9007199254740991L, markFull: true)) + 16;
        var currentBatchBytes = baseEnvelopeBytes;

        void FlushCurrentBatch(ref long currentSeq)
        {
            if (batch.Count == 0) return;

            var candidate = BuildEnvelope(new List<object?>(batch), currentSeq + 1, isFullFrame && batchNumber == 0);
            if (MeasureMsgPackSize(candidate) <= maxEventBytes)
            {
                currentSeq++;
                events.Add(candidate);
                batchNumber++;
            }
            else
            {
                // Safety fallback if exact header size crossed maxEventBytes: emit individual tiles that fit
                // and record every actually-dropped tile rect so RestoreRectPixels recovers it on the next frame.
                for (var b = 0; b < batch.Count; b++)
                {
                    var singleEnv = BuildEnvelope(new List<object?>(1) { batch[b] }, currentSeq + 1, isFullFrame && batchNumber == 0);
                    if (MeasureMsgPackSize(singleEnv) <= maxEventBytes)
                    {
                        currentSeq++;
                        events.Add(singleEnv);
                        batchNumber++;
                    }
                    else
                    {
                        var dropped = batchTiles[b];
                        droppedRects.Add(new Rectangle(dropped.X, dropped.Y, dropped.Width, dropped.Height));
                    }
                }
            }

            batch.Clear();
            batchTiles.Clear();
            currentBatchBytes = baseEnvelopeBytes;
        }

        for (var i = 0; i < tiles.Count; i++)
        {
            var tile = tiles[i];
            var tileMap = tile.ToWireMap();
            var tileBytes = MeasureMsgPackSize(tileMap);

            if (baseEnvelopeBytes + tileBytes > maxEventBytes)
            {
                // Verify exact size for single tile before dropping.
                var singleEnvelope = BuildEnvelope(new List<object?>(1) { tileMap }, seq + 1, isFullFrame && batchNumber == 0);
                if (MeasureMsgPackSize(singleEnvelope) > maxEventBytes)
                {
                    droppedRects.Add(new Rectangle(tile.X, tile.Y, tile.Width, tile.Height));
                    continue;
                }
            }

            if (batch.Count > 0 && currentBatchBytes + tileBytes > maxEventBytes)
            {
                FlushCurrentBatch(ref seq);
            }

            batch.Add(tileMap);
            batchTiles.Add(tile);
            currentBatchBytes += tileBytes;
        }

        FlushCurrentBatch(ref seq);

        return events;
    }

    private static byte[] EncodePng(Bitmap bmp)
    {
        using var ms = new MemoryStream();
        try
        {
            bmp.Save(ms, ImageFormat.Png);
            return ms.ToArray();
        }
        finally
        {
            // M1: Zero internal MemoryStream backing buffer so sensitive UI frame bytes do not linger on heap.
            if (ms.TryGetBuffer(out var seg) && seg.Array is not null)
                SecureBuffer.Zero(seg.Array);
        }
    }

    private static byte[] EncodeJpeg(Bitmap bmp, long quality)
    {
        using var ms = new MemoryStream();
        try
        {
            using var encParams = new EncoderParameters(1);
            using var qualityParam = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
            encParams.Param[0] = qualityParam;
            bmp.Save(ms, JpegCodec!, encParams);
            return ms.ToArray();
        }
        finally
        {
            // M1: Zero internal MemoryStream backing buffer in finally.
            if (ms.TryGetBuffer(out var seg) && seg.Array is not null)
                SecureBuffer.Zero(seg.Array);
        }
    }

    private static ImageCodecInfo? FindCodec(ImageFormat format)
    {
        var encoders = ImageCodecInfo.GetImageEncoders();
        for (var i = 0; i < encoders.Length; i++)
        {
            if (encoders[i].FormatID == format.Guid) return encoders[i];
        }
        return null;
    }
}

internal sealed class CapturedWindowFrame : IDisposable
{
    public CapturedWindowFrame(Bitmap bitmap, int virtualOriginX, int virtualOriginY, int dpi)
    {
        Bitmap = bitmap;
        VirtualOriginX = virtualOriginX;
        VirtualOriginY = virtualOriginY;
        Dpi = dpi;
    }

    public Bitmap Bitmap { get; }
    public int VirtualOriginX { get; }
    public int VirtualOriginY { get; }
    public int Dpi { get; }

    public void Dispose() => Bitmap.Dispose();
}

internal interface IRemoteWinFormsWindowCapture
{
    CapturedWindowFrame? CaptureWindowAndPopups(IntPtr mainHwnd);
}

/// <summary>
/// Captures the active WinForms modal HWND via PrintWindow(..., PW_RENDERFULLCONTENT) and composites any visible
/// owned child popups/dropdowns/menus on the same STA thread via EnumThreadWindows in z-order.
/// </summary>
internal sealed class Win32RemoteWinFormsWindowCapture : IRemoteWinFormsWindowCapture
{
    public static readonly Win32RemoteWinFormsWindowCapture Instance = new();

    private const uint PwRenderFullContent = 0x00000002;
    private const int LogPixelsX = 88;

    public CapturedWindowFrame? CaptureWindowAndPopups(IntPtr mainHwnd)
    {
        if (mainHwnd == IntPtr.Zero || !IsWindow(mainHwnd) || !IsWindowVisible(mainHwnd))
            return null;

        if (!GetWindowRect(mainHwnd, out var mainRect))
            return null;

        var mainW = mainRect.Right - mainRect.Left;
        var mainH = mainRect.Bottom - mainRect.Top;
        if (mainW <= 0 || mainH <= 0) return null;

        var threadId = GetWindowThreadProcessId(mainHwnd, out _);
        var windows = new List<(IntPtr Hwnd, RECT Rect)>();

        if (threadId != 0)
        {
            EnumThreadWindows(threadId, (hwnd, _) =>
            {
                if (hwnd == mainHwnd) return true;
                if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return true;
                if (!GetWindowRect(hwnd, out var r)) return true;
                var w = r.Right - r.Left;
                var h = r.Bottom - r.Top;
                if (w <= 1 || h <= 1) return true;
                // Ignore hidden off-screen owner hosts (e.g., Left = -32000).
                if (r.Left <= -30000 || r.Top <= -30000) return true;
                windows.Add((hwnd, r));
                return true;
            }, IntPtr.Zero);
        }

        // Compute bounding rect covering main modal + visible child popups/dropdowns.
        var minX = mainRect.Left;
        var minY = mainRect.Top;
        var maxX = mainRect.Right;
        var maxY = mainRect.Bottom;
        for (var i = 0; i < windows.Count; i++)
        {
            var r = windows[i].Rect;
            if (r.Left < minX) minX = r.Left;
            if (r.Top < minY) minY = r.Top;
            if (r.Right > maxX) maxX = r.Right;
            if (r.Bottom > maxY) maxY = r.Bottom;
        }

        var totalW = Math.Max(1, Math.Min(3840, maxX - minX));
        var totalH = Math.Max(1, Math.Min(2160, maxY - minY));
        var composite = new Bitmap(totalW, totalH, PixelFormat.Format32bppArgb);
        try
        {
            using (var g = Graphics.FromImage(composite))
            {
                g.Clear(Color.FromArgb(255, 240, 240, 240));
                DrawWindowOnto(g, mainHwnd, mainRect, minX, minY);

                // EnumThreadWindows enumerates top-to-bottom in z-order; paint in reverse so topmost dropdown wins.
                for (var i = windows.Count - 1; i >= 0; i--)
                {
                    DrawWindowOnto(g, windows[i].Hwnd, windows[i].Rect, minX, minY);
                }
            }

            var dpi = QueryWindowDpi(mainHwnd);
            return new CapturedWindowFrame(composite, minX, minY, dpi);
        }
        catch
        {
            composite.Dispose();
            return null;
        }
    }

    private static void DrawWindowOnto(Graphics target, IntPtr hwnd, RECT rect, int originX, int originY)
    {
        var w = rect.Right - rect.Left;
        var h = rect.Bottom - rect.Top;
        if (w <= 0 || h <= 0 || w > 3840 || h > 2160) return;

        using var single = new Bitmap(w, h, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(single))
        {
            var hdc = g.GetHdc();
            try
            {
                if (!PrintWindow(hwnd, hdc, PwRenderFullContent))
                    PrintWindow(hwnd, hdc, 0);
            }
            finally
            {
                g.ReleaseHdc(hdc);
            }
        }
        target.DrawImageUnscaled(single, rect.Left - originX, rect.Top - originY);
    }

    internal static int QueryWindowDpi(IntPtr hwnd)
    {
        try
        {
            var dpi = (int)GetDpiForWindow(hwnd);
            if (dpi >= 48 && dpi <= 480) return dpi;
        }
        catch (EntryPointNotFoundException) { }
        catch (DllNotFoundException) { }

        var hdc = GetDC(hwnd);
        if (hdc != IntPtr.Zero)
        {
            try
            {
                var dpi = GetDeviceCaps(hdc, LogPixelsX);
                if (dpi >= 48 && dpi <= 480) return dpi;
            }
            finally
            {
                ReleaseDC(hwnd, hdc);
            }
        }
        return RemoteWinFormsCoordinateMapper.StandardDpi;
    }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EnumThreadWindows(uint dwThreadId, EnumWindowsProc lpfn, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetDC(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

    [DllImport("gdi32.dll")]
    private static extern int GetDeviceCaps(IntPtr hdc, int index);
}

internal sealed class RemoteWinFormsInputCommand
{
    public RemoteWinFormsInputCommand(
        string kind,
        double x,
        double y,
        string? button,
        int deltaY,
        int keyCode,
        string? text,
        bool ctrl,
        bool alt,
        bool shift)
    {
        Kind = kind;
        X = x;
        Y = y;
        Button = button;
        DeltaY = deltaY;
        KeyCode = keyCode;
        Text = text;
        Ctrl = ctrl;
        Alt = alt;
        Shift = shift;
    }

    public string Kind { get; }
    public double X { get; }
    public double Y { get; }
    public string? Button { get; }
    public int DeltaY { get; }
    public int KeyCode { get; }
    public string? Text { get; }
    public bool Ctrl { get; }
    public bool Alt { get; }
    public bool Shift { get; }
}

internal interface IRemoteWinFormsInputInjector
{
    bool InjectInput(IntPtr hwnd, RemoteWinFormsInputCommand command, MappedWindowPoint point);
    bool ResizeWindow(IntPtr hwnd, int width, int height);
    string? ReadClipboardText(StaDispatcher? sta);
    bool WriteClipboardText(StaDispatcher? sta, string text);
}

internal sealed class Win32RemoteWinFormsInputInjector : IRemoteWinFormsInputInjector
{
    public static readonly Win32RemoteWinFormsInputInjector Instance = new();

    private const uint WmMouseMove = 0x0200;
    private const uint WmLButtonDown = 0x0201;
    private const uint WmLButtonUp = 0x0202;
    private const uint WmRButtonDown = 0x0204;
    private const uint WmRButtonUp = 0x0205;
    private const uint WmMButtonDown = 0x0207;
    private const uint WmMButtonUp = 0x0208;
    private const uint WmMouseWheel = 0x020A;
    private const uint WmKeyDown = 0x0100;
    private const uint WmKeyUp = 0x0101;
    private const uint WmChar = 0x0102;
    private const uint WmSysKeyDown = 0x0104;
    private const uint WmSysKeyUp = 0x0105;
    private const uint WmCut = 0x0300;
    private const uint WmCopy = 0x0301;
    private const uint WmPaste = 0x0302;
    private const uint EmSetSel = 0x00B1;
    private const uint SwpNoMove = 0x0002;
    private const uint SwpNoZOrder = 0x0004;
    private const uint SwpNoActivate = 0x0010;
    private const uint CfUnicodeText = 13;
    private const uint GmemMoveable = 0x0002;

    public bool InjectInput(IntPtr hwnd, RemoteWinFormsInputCommand command, MappedWindowPoint point)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;

        switch (command.Kind)
        {
            case "mouseMove":
            case "mouseDown":
            case "mouseUp":
            {
                var target = ResolveChildTarget(hwnd, point.ScreenX, point.ScreenY, out var targetX, out var targetY);
                var lParam = RemoteWinFormsCoordinateMapper.PackLParam(targetX, targetY);
                uint msg;
                if (command.Kind == "mouseMove") msg = WmMouseMove;
                else if (command.Kind == "mouseDown")
                    msg = command.Button == "right" ? WmRButtonDown : command.Button == "middle" ? WmMButtonDown : WmLButtonDown;
                else
                    msg = command.Button == "right" ? WmRButtonUp : command.Button == "middle" ? WmMButtonUp : WmLButtonUp;

                var wParam = BuildMouseFlags(command);
                return PostMessage(target, msg, new IntPtr(wParam), lParam);
            }
            case "mouseWheel":
            {
                var target = ResolveChildTarget(hwnd, point.ScreenX, point.ScreenY, out _, out _);
                var wheelDelta = (short)Math.Max(short.MinValue, Math.Min(short.MaxValue, command.DeltaY));
                var wParam = ((int)(ushort)wheelDelta << 16) | (BuildMouseFlags(command) & 0xFFFF);
                var lParam = RemoteWinFormsCoordinateMapper.PackLParam(point.ScreenX, point.ScreenY);
                return PostMessage(target, WmMouseWheel, new IntPtr(wParam), lParam);
            }
            case "keyDown":
            {
                // M3: Target the focused child control via GetGUIThreadInfo(threadId).hwndFocus
                // and translate standard Ctrl+V/C/X/A shortcuts directly to Win32 edit messages!
                var focusTarget = ResolveFocusedKeyboardTarget(hwnd);
                if (command.Ctrl && !command.Alt)
                {
                    var shortcut = TryResolveCtrlEditShortcut(command.KeyCode);
                    if (shortcut.HasValue)
                    {
                        var (msg, wParam, lParam) = shortcut.Value;
                        return PostMessage(focusTarget, msg, wParam, lParam);
                    }
                }
                var downMsg = command.Alt && !command.Ctrl ? WmSysKeyDown : WmKeyDown;
                return PostMessage(focusTarget, downMsg, new IntPtr(command.KeyCode & 0xFFFF), IntPtr.Zero);
            }
            case "keyUp":
            {
                var focusTarget = ResolveFocusedKeyboardTarget(hwnd);
                var upMsg = command.Alt && !command.Ctrl ? WmSysKeyUp : WmKeyUp;
                return PostMessage(focusTarget, upMsg, new IntPtr(command.KeyCode & 0xFFFF), new IntPtr(unchecked((int)0xC0000001)));
            }
            case "textInput":
            {
                if (string.IsNullOrEmpty(command.Text)) return true;
                var focusTarget = ResolveFocusedKeyboardTarget(hwnd);
                var ok = true;
                for (var i = 0; i < command.Text!.Length; i++)
                {
                    if (!PostMessage(focusTarget, WmChar, new IntPtr(command.Text[i]), IntPtr.Zero))
                        ok = false;
                }
                return ok;
            }
            default:
                return false;
        }
    }

    internal static (uint Message, IntPtr WParam, IntPtr LParam)? TryResolveCtrlEditShortcut(int keyCode)
    {
        return (keyCode & 0xFFFF) switch
        {
            0x56 => (WmPaste, IntPtr.Zero, IntPtr.Zero),         // Ctrl+V
            0x43 => (WmCopy, IntPtr.Zero, IntPtr.Zero),          // Ctrl+C
            0x58 => (WmCut, IntPtr.Zero, IntPtr.Zero),           // Ctrl+X
            0x41 => (EmSetSel, IntPtr.Zero, new IntPtr(-1)),     // Ctrl+A
            _ => null
        };
    }

    private static IntPtr ResolveFocusedKeyboardTarget(IntPtr rootHwnd)
    {
        var threadId = GetWindowThreadProcessId(rootHwnd, out _);
        if (threadId != 0)
        {
            var info = new GUITHREADINFO { cbSize = Marshal.SizeOf<GUITHREADINFO>() };
            if (GetGUIThreadInfo(threadId, ref info) && info.hwndFocus != IntPtr.Zero && IsWindow(info.hwndFocus))
                return info.hwndFocus;
        }
        return rootHwnd;
    }

    public bool ResizeWindow(IntPtr hwnd, int width, int height)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;
        var clampedW = Math.Max(320, Math.Min(3840, width));
        var clampedH = Math.Max(240, Math.Min(2160, height));
        return SetWindowPos(hwnd, IntPtr.Zero, 0, 0, clampedW, clampedH, SwpNoMove | SwpNoZOrder | SwpNoActivate);
    }

    public string? ReadClipboardText(StaDispatcher? sta)
    {
        _ = sta;
        if (!OpenClipboard(IntPtr.Zero)) return null;
        try
        {
            var handle = GetClipboardData(CfUnicodeText);
            if (handle == IntPtr.Zero) return string.Empty;
            var ptr = GlobalLock(handle);
            if (ptr == IntPtr.Zero) return string.Empty;
            try
            {
                return Marshal.PtrToStringUni(ptr) ?? string.Empty;
            }
            finally
            {
                GlobalUnlock(handle);
            }
        }
        finally
        {
            CloseClipboard();
        }
    }

    public bool WriteClipboardText(StaDispatcher? sta, string text)
    {
        _ = sta;
        if (!OpenClipboard(IntPtr.Zero)) return false;
        try
        {
            EmptyClipboard();
            var bytes = Encoding.Unicode.GetBytes(text + "\0");
            var hGlobal = GlobalAlloc(GmemMoveable, (UIntPtr)bytes.Length);
            if (hGlobal == IntPtr.Zero)
            {
                SecureBuffer.Zero(bytes);
                return false;
            }
            var ptr = GlobalLock(hGlobal);
            if (ptr == IntPtr.Zero)
            {
                SecureBuffer.Zero(bytes);
                GlobalFree(hGlobal);
                return false;
            }
            try
            {
                Marshal.Copy(bytes, 0, ptr, bytes.Length);
            }
            finally
            {
                SecureBuffer.Zero(bytes);
                GlobalUnlock(hGlobal);
            }
            if (SetClipboardData(CfUnicodeText, hGlobal) == IntPtr.Zero)
            {
                GlobalFree(hGlobal);
                return false;
            }
            return true;
        }
        finally
        {
            CloseClipboard();
        }
    }

    private static IntPtr ResolveChildTarget(IntPtr rootHwnd, int screenX, int screenY, out int clientX, out int clientY)
    {
        var pt = new POINT { X = screenX, Y = screenY };
        var child = WindowFromPoint(pt);
        var target = child != IntPtr.Zero && IsChildOrSelf(rootHwnd, child) ? child : rootHwnd;
        var clientPt = pt;
        if (ScreenToClient(target, ref clientPt))
        {
            clientX = clientPt.X;
            clientY = clientPt.Y;
        }
        else
        {
            clientX = 0;
            clientY = 0;
        }
        return target;
    }

    internal static bool IsChildOrSameThreadPopup(
        IntPtr root,
        IntPtr candidate,
        Func<IntPtr, IntPtr> getParent,
        Func<IntPtr, (uint ThreadId, uint ProcessId)> getThreadProcess)
    {
        if (candidate == IntPtr.Zero) return false;
        var cur = candidate;
        for (var depth = 0; depth < 32 && cur != IntPtr.Zero; depth++)
        {
            if (cur == root) return true;
            cur = getParent(cur);
        }
        // M3: Also allow top-level owned popups/ComboBox dropdowns (ComboLBox / ToolStripDropDown)
        // created on the exact same STA UI thread and process!
        var rootIds = getThreadProcess(root);
        var candIds = getThreadProcess(candidate);
        return rootIds.ThreadId != 0
            && rootIds.ProcessId != 0
            && rootIds.ThreadId == candIds.ThreadId
            && rootIds.ProcessId == candIds.ProcessId;
    }

    private static bool IsChildOrSelf(IntPtr root, IntPtr candidate)
    {
        return IsChildOrSameThreadPopup(
            root,
            candidate,
            GetParent,
            h =>
            {
                var tid = GetWindowThreadProcessId(h, out var pid);
                return (tid, pid);
            });
    }

    private static int BuildMouseFlags(RemoteWinFormsInputCommand command)
    {
        var flags = 0;
        if (command.Ctrl) flags |= 0x0008;
        if (command.Shift) flags |= 0x0004;
        if (command.Button == "left" && command.Kind == "mouseDown") flags |= 0x0001;
        if (command.Button == "right" && command.Kind == "mouseDown") flags |= 0x0002;
        if (command.Button == "middle" && command.Kind == "mouseDown") flags |= 0x0010;
        return flags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct GUITHREADINFO
    {
        public int cbSize;
        public int flags;
        public IntPtr hwndActive;
        public IntPtr hwndFocus;
        public IntPtr hwndCapture;
        public IntPtr hwndMenuOwner;
        public IntPtr hwndMoveSize;
        public IntPtr hwndCaret;
        public RECT rcCaret;
    }

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(POINT point);

    [DllImport("user32.dll")]
    private static extern IntPtr GetParent(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenClipboard(IntPtr hWndNewOwner);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EmptyClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetClipboardData(uint uFormat);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalLock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GlobalUnlock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalFree(IntPtr hMem);
}

/// <summary>
/// Manages one active Tier 2A embedded remote WinForms streaming session:
/// - Validates interactive non-Session-0 unlocked desktop fail-closed BEFORE streaming.
/// - Polls dirty-rect GDI+ PNG tiles (<= 192 KiB each) on a background MTA thread and emits
///   them via RequestContext.SendEvent(..., sensitive: true).
/// - Accepts off-STA input, clipboard, and resize commands while STA is blocked in Form.ShowDialog().
/// </summary>
internal sealed class RemoteWinFormsStreamSession : IDisposable
{
    public const string HostDesktopVisibilityWarning =
        "The native WinForms dialog is currently visible on the interactive Windows host desktop.";

    private readonly string sessionId;
    private readonly WinFormsModalTracker modalTracker;
    private readonly RequestContext requestContext;
    private readonly IInteractiveDesktopProbe desktopProbe;
    private readonly IRemoteWinFormsWindowCapture windowCapture;
    private readonly IRemoteWinFormsInputInjector inputInjector;
    private readonly RemoteWinFormsTileEncoder tileEncoder = new();
    private readonly CancellationTokenSource stopCts = new();
    private readonly int captureIntervalMs;
    private readonly double clientDpiScale;

    private readonly object geometryGate = new();
    private int currentOriginX;
    private int currentOriginY;
    private int currentWidth = 800;
    private int currentHeight = 600;
    private int currentDpi = RemoteWinFormsCoordinateMapper.StandardDpi;
    private bool forceFullFrame = true;
    private bool announcedReady;
    private long frameSeq;
    private Task? loopTask;
    private int disposed;

    public RemoteWinFormsStreamSession(
        string sessionId,
        WinFormsModalTracker modalTracker,
        RequestContext requestContext,
        double clientDpiScale = 1.0,
        IInteractiveDesktopProbe? desktopProbe = null,
        IRemoteWinFormsWindowCapture? windowCapture = null,
        IRemoteWinFormsInputInjector? inputInjector = null,
        int captureIntervalMs = 50)
    {
        this.sessionId = sessionId ?? throw new ArgumentNullException(nameof(sessionId));
        this.modalTracker = modalTracker ?? throw new ArgumentNullException(nameof(modalTracker));
        this.requestContext = requestContext ?? throw new ArgumentNullException(nameof(requestContext));
        this.clientDpiScale = clientDpiScale <= 0.1 ? 1.0 : Math.Max(0.25, Math.Min(4.0, clientDpiScale));
        this.desktopProbe = desktopProbe ?? WindowsInteractiveDesktopProbe.Instance;
        this.windowCapture = windowCapture ?? Win32RemoteWinFormsWindowCapture.Instance;
        this.inputInjector = inputInjector ?? Win32RemoteWinFormsInputInjector.Instance;
        this.captureIntervalMs = Math.Max(16, Math.Min(500, captureIntervalMs));
    }

    public string SessionId => sessionId;

    public static InteractiveDesktopStatus EnsureInteractiveDesktopOrThrow(IInteractiveDesktopProbe? probe = null)
    {
        var status = (probe ?? WindowsInteractiveDesktopProbe.Instance).Probe();
        if (!status.Available)
        {
            throw new RequestException(
                "WINFORMS_DESKTOP_UNAVAILABLE",
                status.Reason ?? "Interactive Windows desktop is unavailable for remote WinForms streaming.");
        }
        return status;
    }

    public void Start()
    {
        if (loopTask is not null) return;
        loopTask = Task.Run(CaptureLoopAsync);
    }

    public bool ForwardInput(RemoteWinFormsInputCommand command, out MappedWindowPoint mapped)
    {
        int originX, originY, width, height, dpi;
        lock (geometryGate)
        {
            originX = currentOriginX;
            originY = currentOriginY;
            width = currentWidth;
            height = currentHeight;
            dpi = currentDpi;
        }

        mapped = RemoteWinFormsCoordinateMapper.MapToWindow(
            command.X,
            command.Y,
            originX,
            originY,
            width,
            height,
            dpi,
            clientDpiScale);

        var hwnd = modalTracker.GetHandleForSession(sessionId);
        if (hwnd == IntPtr.Zero) return false;
        return inputInjector.InjectInput(hwnd, command, mapped);
    }

    public bool Resize(int width, int height, out int appliedWidth, out int appliedHeight)
    {
        appliedWidth = Math.Max(320, Math.Min(3840, width));
        appliedHeight = Math.Max(240, Math.Min(2160, height));
        var hwnd = modalTracker.GetHandleForSession(sessionId);
        if (hwnd == IntPtr.Zero) return false;
        var ok = inputInjector.ResizeWindow(hwnd, appliedWidth, appliedHeight);
        if (ok)
        {
            lock (geometryGate)
            {
                currentWidth = appliedWidth;
                currentHeight = appliedHeight;
                forceFullFrame = true;
            }
        }
        return ok;
    }

    public string? ReadClipboard(StaDispatcher? sta) => inputInjector.ReadClipboardText(sta);

    public bool WriteClipboard(StaDispatcher? sta, string text) => inputInjector.WriteClipboardText(sta, text);

    private readonly object tileEncoderGate = new();

    private async Task CaptureLoopAsync()
    {
        try
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(stopCts.Token, requestContext.Token);
            var ct = linked.Token;
            var desktopCheckTicks = 0;

            while (!ct.IsCancellationRequested)
            {
                try
                {
                    // L1: Probe interactive unlocked desktop every 2 ticks (~100 ms) BEFORE PrintWindow so
                    // mid-session locks terminate immediately without streaming sustained black frames.
                    if ((desktopCheckTicks++ % 2) == 0)
                    {
                        var desktop = desktopProbe.Probe();
                        if (!desktop.Available)
                        {
                            requestContext.SendEvent(
                                new Dictionary<string, object?>(StringComparer.Ordinal)
                                {
                                    ["type"] = "winforms.desktopLocked",
                                    ["sessionId"] = sessionId,
                                    ["reason"] = desktop.Reason ?? "Interactive Windows desktop became unavailable."
                                },
                                droppable: false,
                                sensitive: true);
                            break;
                        }
                    }

                    var hwnd = modalTracker.GetHandleForSession(sessionId);
                    if (hwnd != IntPtr.Zero)
                    {
                        using var frame = windowCapture.CaptureWindowAndPopups(hwnd);
                        if (frame is not null)
                        {
                            bool sendFull;
                            lock (geometryGate)
                            {
                                currentOriginX = frame.VirtualOriginX;
                                currentOriginY = frame.VirtualOriginY;
                                currentWidth = frame.Bitmap.Width;
                                currentHeight = frame.Bitmap.Height;
                                currentDpi = frame.Dpi;
                                sendFull = forceFullFrame;
                                forceFullFrame = false;
                            }

                            if (!announcedReady)
                            {
                                announcedReady = true;
                                requestContext.SendEvent(
                                    new Dictionary<string, object?>(StringComparer.Ordinal)
                                    {
                                        ["type"] = "winforms.sessionReady",
                                        ["sessionId"] = sessionId,
                                        ["width"] = (long)frame.Bitmap.Width,
                                        ["height"] = (long)frame.Bitmap.Height,
                                        ["dpi"] = (long)frame.Dpi,
                                        ["dpiScale"] = RemoteWinFormsCoordinateMapper.ScaleForDpi(frame.Dpi),
                                        ["virtualOriginX"] = (long)frame.VirtualOriginX,
                                        ["virtualOriginY"] = (long)frame.VirtualOriginY,
                                        ["hostDesktopVisibleWarning"] = HostDesktopVisibilityWarning
                                    },
                                    droppable: false,
                                    sensitive: true);
                            }

                            IReadOnlyList<Dictionary<string, object?>> events;
                            lock (tileEncoderGate)
                            {
                                if (ct.IsCancellationRequested) break;
                                events = tileEncoder.EncodeFrameEvents(
                                    frame.Bitmap,
                                    sessionId,
                                    ref frameSeq,
                                    frame.Dpi,
                                    frame.VirtualOriginX,
                                    frame.VirtualOriginY,
                                    forceFullFrame: sendFull);
                            }

                            for (var i = 0; i < events.Count && !ct.IsCancellationRequested; i++)
                            {
                                requestContext.SendEvent(events[i], droppable: true, sensitive: true);
                            }
                        }
                    }

                    await Task.Delay(captureIntervalMs, ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch
                {
                    // Transient GDI capture failure while dialog animates/closes; keep streaming loop resilient.
                    try { await Task.Delay(captureIntervalMs, ct).ConfigureAwait(false); } catch { break; }
                }
            }
        }
        finally
        {
            // M2: Reset tileEncoder strictly inside CaptureLoopAsync's finally under lock so Dispose() never races with HasTileChanged.
            lock (tileEncoderGate)
            {
                tileEncoder.Reset();
            }
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        try { stopCts.Cancel(); } catch { }
        var task = loopTask;
        if (task is null)
        {
            lock (tileEncoderGate) tileEncoder.Reset();
            stopCts.Dispose();
            return;
        }
        // M2: Only dispose stopCts after CaptureLoopAsync finishes (avoids ObjectDisposedException if PrintWindow > 500 ms).
        if (task.Wait(TimeSpan.FromMilliseconds(500)))
        {
            stopCts.Dispose();
        }
        else
        {
            _ = task.ContinueWith(_ =>
            {
                try { stopCts.Dispose(); } catch { }
            }, TaskScheduler.Default);
        }
    }
}

/// <summary>
/// Thread-safe registry tracking the active Tier 2A RemoteWinFormsStreamSession so off-STA handlers
/// (`ssisHost.winforms.input`, `clipboard`, `resize`) can interact with the streamed modal while STA is blocked.
/// </summary>
internal sealed class RemoteWinFormsSessionRegistry
{
    private readonly object gate = new();
    private RemoteWinFormsStreamSession? active;

    public bool TryRegister(RemoteWinFormsStreamSession session)
    {
        if (session is null) throw new ArgumentNullException(nameof(session));
        lock (gate)
        {
            if (active is not null) return false;
            active = session;
            return true;
        }
    }

    public void Register(RemoteWinFormsStreamSession session)
    {
        if (session is null) throw new ArgumentNullException(nameof(session));
        lock (gate) active = session;
    }

    public void Unregister(string sessionId)
    {
        lock (gate)
        {
            if (active is not null && string.Equals(active.SessionId, sessionId, StringComparison.Ordinal))
                active = null;
        }
    }

    public RemoteWinFormsStreamSession? TryGet(string? sessionId)
    {
        lock (gate)
        {
            if (active is null) return null;
            if (sessionId is null || string.Equals(active.SessionId, sessionId, StringComparison.Ordinal))
                return active;
            return null;
        }
    }
}
