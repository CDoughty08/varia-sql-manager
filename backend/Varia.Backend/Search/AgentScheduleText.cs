using System.Globalization;

namespace Varia.Backend.Search;

/// <summary>Formats msdb <c>sysschedules</c> integer timing columns into SSMS-style human-readable sentences so Search Objects
/// can match schedule cadences (e.g. "02:00", "every 15 minutes", "Monday", "Agent starts", "disabled").</summary>
internal static class AgentScheduleText
{
    private static readonly string[] DayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

    public static string Describe(bool enabled, int freqType, int freqInterval, int freqSubdayType, int freqSubdayInterval,
        int freqRelativeInterval, int freqRecurrenceFactor, int activeStartDate, int activeEndDate, int activeStartTime, int activeEndTime)
    {
        var sentence = freqType switch
        {
            1 => "Occurs once on " + FormatDate(activeStartDate) + " at " + FormatTime(activeStartTime),
            4 => "Occurs every " + (freqInterval <= 1 ? "day" : freqInterval.ToString(CultureInfo.InvariantCulture) + " days") + " " + DailyPart(freqSubdayType, freqSubdayInterval, activeStartTime, activeEndTime),
            8 => "Occurs every " + (freqRecurrenceFactor <= 1 ? "week" : freqRecurrenceFactor.ToString(CultureInfo.InvariantCulture) + " weeks") + " on " + WeeklyDays(freqInterval) + " " + DailyPart(freqSubdayType, freqSubdayInterval, activeStartTime, activeEndTime),
            16 => "Occurs every " + (freqRecurrenceFactor <= 1 ? "month" : freqRecurrenceFactor.ToString(CultureInfo.InvariantCulture) + " months") + " on day " + freqInterval.ToString(CultureInfo.InvariantCulture) + " " + DailyPart(freqSubdayType, freqSubdayInterval, activeStartTime, activeEndTime),
            32 => "Occurs every " + (freqRecurrenceFactor <= 1 ? "month" : freqRecurrenceFactor.ToString(CultureInfo.InvariantCulture) + " months") + " on the " + RelativeWord(freqRelativeInterval) + " " + RelativeDay(freqInterval) + " " + DailyPart(freqSubdayType, freqSubdayInterval, activeStartTime, activeEndTime),
            64 => "Starts automatically when SQL Server Agent starts",
            128 => "Starts whenever the CPUs become idle",
            _ => "Schedule"
        };
        if (freqType is 4 or 8 or 16 or 32 && activeStartDate > 0)
        {
            sentence += ". Active from " + FormatDate(activeStartDate);
            if (activeEndDate > 0 && activeEndDate < 99991231) sentence += " to " + FormatDate(activeEndDate);
        }
        return enabled ? sentence : sentence + " (disabled)";
    }

    private static string DailyPart(int subdayType, int interval, int startTime, int endTime)
    {
        if (subdayType is 0 or 1) return "at " + FormatTime(startTime);
        var unit = subdayType switch { 2 => "second", 4 => "minute", 8 => "hour", _ => "unit" };
        var count = Math.Max(1, interval);
        var end = endTime == 0 ? 235959 : endTime;
        return "every " + count.ToString(CultureInfo.InvariantCulture) + " " + unit + (count == 1 ? "" : "s") + " between " + FormatTime(startTime) + " and " + FormatTime(end);
    }

    private static string WeeklyDays(int bits)
    {
        var days = new List<string>(7);
        for (var i = 0; i < DayNames.Length; i++)
            if ((bits & (1 << i)) != 0) days.Add(DayNames[i]);
        return days.Count == 0 ? "no days" : string.Join(", ", days);
    }

    private static string RelativeWord(int code) => code switch { 1 => "first", 2 => "second", 4 => "third", 8 => "fourth", 16 => "last", _ => "#" + code.ToString(CultureInfo.InvariantCulture) };

    private static string RelativeDay(int code) => code switch
    {
        1 => "Sunday", 2 => "Monday", 3 => "Tuesday", 4 => "Wednesday", 5 => "Thursday", 6 => "Friday", 7 => "Saturday",
        8 => "day", 9 => "weekday", 10 => "weekend day", _ => "#" + code.ToString(CultureInfo.InvariantCulture)
    };

    private static string FormatDate(int yyyymmdd)
    {
        if (yyyymmdd < 10000101) return yyyymmdd.ToString(CultureInfo.InvariantCulture);
        return string.Create(CultureInfo.InvariantCulture, $"{yyyymmdd / 10000:D4}-{yyyymmdd / 100 % 100:D2}-{yyyymmdd % 100:D2}");
    }

    private static string FormatTime(int hhmmss)
    {
        var clamped = Math.Clamp(hhmmss, 0, 235959);
        var h = clamped / 10000;
        var m = clamped / 100 % 100;
        var s = clamped % 100;
        return s == 0 ? string.Create(CultureInfo.InvariantCulture, $"{h:D2}:{m:D2}") : string.Create(CultureInfo.InvariantCulture, $"{h:D2}:{m:D2}:{s:D2}");
    }
}
