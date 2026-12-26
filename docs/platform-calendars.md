# Calendars

Part of the [platform proposal](platform-proposal.md). Status: my proposal, for stage 3. Only the date rules were tried,
in C#.

A calendar says which days are working days, and which fiscal period a day is in. It belongs to an environment, not to the
whole server, and can be copied to another environment. It has versions, and is
[exported](platform-events.md#copies-in-git) like jobs. Saving a change lists every start that moves.

```kdl
calendar norway id=c5n2r {
  working-days mon tue wed thu fri
  off "2026-12-25" "Christmas Day"
  working "2026-12-19" "Stocktaking"
  filled-until "2026-12-31"
  fiscal-months first=4 named-by=end
}
```

Make as many as you need, each with its own weekend. One can combine others: a day works only if it works in all of
them. The time zone belongs to the schedule.

## Schedules that use a calendar

| Setting | Choices |
| --- | --- |
| **Which day** | Every working day. The first, third or last working day of a month or fiscal period. The last day of the month. A fixed day, such as the 15th |
| **If it is not a working day** | Previous working day, next, next but in the same month, skip, or run anyway |
| **When** | At 02:15 that day, or **the next morning**, so Friday's data loads early on Saturday |

- **The day moves first.** Then the [clock-change rule](platform-events.md#schedules-and-webhooks-in-detail) applies to
  the new day.
- **Two dates that move to the same day** give one start.
- **A day that does not exist,** such as the 21st working day of February 2026, gives no start.
- **Data windows leave no gap.** Each runs from the end of the window before it to this day, even if the calendar has
  changed since.
- **The preview** lists the next starts and why each moved: *Thu 24 Dec, moved from Fri 25 Dec, Christmas Day*.

**When the calendar runs out.** An alert opens 60 days before *filled until*. After that date only the working week
counts, and the preview marks those starts *not certain*. You can also choose that schedules stop and C# gives an error.

**Fiscal periods** are months or weeks. Above, the year starts in April and is named after the calendar year it ends in.
Weeks look like this: `fiscal-weeks 4 4 5`. For weeks you list the first day of each fiscal
year, and of one year more, so that Rune knows where the last one ends. Rune checks that each has 52 or 53 weeks, and
puts week 53 in the last month.

## In a graph

A graph takes a calendar as a parameter, `parameter days type=calendar`. On a laptop, an exported file fills it.

```csharp
days.IsWorkingDay(day)
days.AddWorkingDays(day, -1)           // the working day before
days.WorkingDayOfMonth(day, -1) == day // is it month end?
days.Period(day).Month                 // also Year, Week, First, Last
```

`day` is a date, so the graph decides the time zone. A retry reads the same calendar version.

## Holidays

Import them from an `.ics` file, or a query with a date and a name, and untick days you work. The query runs on your own
computer with your personal connection, never on a worker. Entries Rune cannot
read are listed. Varia ships no holidays. The MIT project [holidays](https://github.com/vacanza/holidays)
exports `.ics` files for 250 country codes.

## Compared with others

SQL Server Agent [knows the last weekday of a
month](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-add-jobschedule-transact-sql)
but has no holidays.
[Quartz.NET](https://www.quartz-scheduler.net/apidoc/4.x/api/Quartz.Impl.Calendar.html) calendars leave out days or
times. In [Airflow](https://airflow.apache.org/docs/apache-airflow/stable/howto/timetable.html) you write a timetable in
Python. [Control-M](https://documents.bmc.com/supportu/controlm-saas/en-US/Documentation/Calendars.htm) is closest, with
working days, moved starts and periods.
