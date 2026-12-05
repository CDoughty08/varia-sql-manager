using System.Globalization;

namespace Varia.Ssis.Core.Expressions;

public sealed record SsisSystemVariableDescriptor(
    string Name,
    SsisDataType DataType,
    string DefaultPreview,
    string Description);

public static class SsisSystemVariables
{
    public static IReadOnlyList<SsisSystemVariableDescriptor> BuildForPackage(DtsxPackage? package, DateTime? referenceUtc = null)
    {
        var now = (referenceUtc ?? DateTime.UtcNow).ToLocalTime();
        var nowText = now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture);
        var pkgName = string.IsNullOrWhiteSpace(package?.ObjectName) ? "Package" : package.ObjectName;
        var pkgId = string.IsNullOrWhiteSpace(package?.DtsId) ? "{00000000-0000-0000-0000-000000000000}" : package.DtsId;
        var creationDate = string.IsNullOrWhiteSpace(package?.CreationDate) ? nowText : package.CreationDate;
        var creatorName = string.IsNullOrWhiteSpace(package?.CreatorName) ? Environment.UserName : package.CreatorName;
        var creatorMachine = string.IsNullOrWhiteSpace(package?.CreatorComputerName) ? Environment.MachineName : package.CreatorComputerName;
        var localeId = (package?.LocaleId ?? 1033).ToString(CultureInfo.InvariantCulture);
        var versionBuild = (package?.VersionBuild ?? 1).ToString(CultureInfo.InvariantCulture);

        return
        [
            new("PackageName", SsisDataType.Wstr(260), pkgName, "Name of the active SSIS package."),
            new("PackageID", SsisDataType.Wstr(64), pkgId, "Unique DTSID GUID of the active package."),
            new("ExecutionInstanceGUID", SsisDataType.Wstr(64), "{00000000-0000-0000-0000-000000000001}", "Runtime execution instance GUID."),
            new("MachineName", SsisDataType.Wstr(128), Environment.MachineName, "Name of the machine executing the package."),
            new("UserName", SsisDataType.Wstr(128), Environment.UserName, "User account executing the package."),
            new("StartTime", SsisDataType.DbTimestamp, nowText, "Timestamp when package execution started."),
            new("ContainerStartTime", SsisDataType.DbTimestamp, nowText, "Timestamp when the current container started."),
            new("CreationDate", SsisDataType.DbTimestamp, creationDate, "Date the package was originally created."),
            new("CreatorName", SsisDataType.Wstr(128), creatorName, "Author who created the package."),
            new("CreatorComputerName", SsisDataType.Wstr(128), creatorMachine, "Computer on which the package was created."),
            new("LocaleID", SsisDataType.I4, localeId, "Windows locale identifier (LCID) of the package."),
            new("VersionBuild", SsisDataType.I4, versionBuild, "Build number of the package."),
            new("VersionMajor", SsisDataType.I4, "1", "Major version of the package."),
            new("VersionMinor", SsisDataType.I4, "0", "Minor version of the package."),
            new("TaskName", SsisDataType.Wstr(260), pkgName, "Name of the active task or container."),
            new("TaskID", SsisDataType.Wstr(64), pkgId, "Unique DTSID GUID of the active task."),
            new("InteractiveMode", SsisDataType.Bool, "False", "Indicates whether the package is running interactively."),
            new("OfflineMode", SsisDataType.Bool, "False", "Indicates whether the package is in offline design mode."),
            new("ServerExecutionID", SsisDataType.I8, "0", "SSISDB catalog execution_id when run on server (0 locally)."),
            new("SourceName", SsisDataType.Wstr(260), pkgName, "Name of the object that raised an event."),
            new("ErrorCode", SsisDataType.I4, "0", "Error code inside an OnError event handler."),
            new("ErrorDescription", SsisDataType.Wstr(1024), string.Empty, "Error description inside an OnError event handler."),
        ];
    }

    public static void PopulateContext(SsisExpressionEvaluationContext context, DtsxPackage? package, DateTime? referenceUtc = null)
    {
        foreach (var descriptor in BuildForPackage(package, referenceUtc))
        {
            if (SsisValue.TryParseDesignValue(descriptor.DefaultPreview, descriptor.DataType, out var val))
            {
                context.AddBinding(new SsisExpressionVariableBinding("System", descriptor.Name, val));
            }
        }
    }
}
