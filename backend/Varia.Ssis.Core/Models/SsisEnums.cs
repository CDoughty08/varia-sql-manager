namespace Varia.Ssis.Core;

public enum SsisTargetServerVersion
{
    SqlServer2019 = 150,
    SqlServer2022 = 160,
    SqlServer2025 = 170,
}

public enum SsisDeploymentModel
{
    Project = 0,
    Package = 1,
}

public enum SsisProtectionLevel
{
    DontSaveSensitive = 0,
    EncryptSensitiveWithUserKey = 1,
    EncryptSensitiveWithPassword = 2,
    EncryptAllWithPassword = 3,
    EncryptAllWithUserKey = 4,
    ServerStorage = 5,
}

public enum SsisCipherAlgorithm
{
    TripleDesCbc = 0,
    Aes256Cbc = 1,
}

public enum DtsxSaveMode
{
    /// <summary>Strips <c>&lt;DTS:DesignTimeProperties&gt;</c> so Git diffs contain logical changes only.</summary>
    CleanGit = 0,
    /// <summary>Preserves existing <c>&lt;DTS:DesignTimeProperties&gt;</c> untouched for mixed SSDT/Varia teams.</summary>
    MixedTeam = 1,
}

public static class SsisEnumParsing
{
    public static string ToDtprojString(this SsisTargetServerVersion version) => version switch
    {
        SsisTargetServerVersion.SqlServer2019 => "SQLServer2019",
        SsisTargetServerVersion.SqlServer2022 => "SQLServer2022",
        SsisTargetServerVersion.SqlServer2025 => "SQLServer2025",
        _ => throw new ArgumentOutOfRangeException(nameof(version), version, "Unsupported target server version."),
    };

    public static string ToAssemblyBand(this SsisTargetServerVersion version) => version switch
    {
        SsisTargetServerVersion.SqlServer2019 => "15.0",
        SsisTargetServerVersion.SqlServer2022 => "16.0",
        SsisTargetServerVersion.SqlServer2025 => "17.0",
        _ => throw new ArgumentOutOfRangeException(nameof(version), version, "Unsupported target server version."),
    };

    public static bool TryParseTargetServerVersion(string? value, out SsisTargetServerVersion version)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            version = SsisTargetServerVersion.SqlServer2022;
            return false;
        }

        switch (value.Trim().ToUpperInvariant())
        {
            case "SQLSERVER2019" or "150" or "15.0":
                version = SsisTargetServerVersion.SqlServer2019;
                return true;
            case "SQLSERVER2022" or "160" or "16.0":
                version = SsisTargetServerVersion.SqlServer2022;
                return true;
            case "SQLSERVER2025" or "170" or "17.0":
                version = SsisTargetServerVersion.SqlServer2025;
                return true;
            default:
                version = SsisTargetServerVersion.SqlServer2022;
                return false;
        }
    }

    public static bool TryParseDeploymentModel(string? value, out SsisDeploymentModel model)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            model = SsisDeploymentModel.Project;
            return false;
        }

        switch (value.Trim().ToUpperInvariant())
        {
            case "PROJECT":
                model = SsisDeploymentModel.Project;
                return true;
            case "PACKAGE":
                model = SsisDeploymentModel.Package;
                return true;
            default:
                model = SsisDeploymentModel.Project;
                return false;
        }
    }

    public static bool TryParseProtectionLevel(string? value, out SsisProtectionLevel level)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            level = SsisProtectionLevel.EncryptSensitiveWithUserKey;
            return false;
        }

        var trimmed = value.Trim();
        if (int.TryParse(trimmed, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var numeric)
            && Enum.IsDefined(typeof(SsisProtectionLevel), numeric))
        {
            level = (SsisProtectionLevel)numeric;
            return true;
        }

        if (Enum.TryParse<SsisProtectionLevel>(trimmed, ignoreCase: true, out var parsed) && Enum.IsDefined(parsed))
        {
            level = parsed;
            return true;
        }

        level = SsisProtectionLevel.EncryptSensitiveWithUserKey;
        return false;
    }
}
