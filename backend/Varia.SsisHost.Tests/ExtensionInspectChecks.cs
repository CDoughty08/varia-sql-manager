using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Linq;
using System.Text;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;

namespace Varia.SsisHost.Tests;

internal static class ExtensionInspectChecks
{
    private enum SampleExecutionMode
    {
        Interactive,
        Batch,
        Streaming
    }

    private sealed class SyntheticAceCustomTask
    {
        [Category("Query & Script")]
        [DisplayName("BigQuery SQL")]
        [Description("GoogleSQL query executed via Ace.CodeEditor.")]
        [Editor("Ace.CodeEditor.SqlCodeEditor, Ace.CodeEditor", "System.Drawing.Design.UITypeEditor")]
        public string QueryText { get; set; } = "SELECT customer_id, SUM(amount)\nFROM `analytics.prod.orders`\nGROUP BY 1";

        [Category("Execution")]
        [Description("Execution mode for the job.")]
        public SampleExecutionMode Mode { get; set; } = SampleExecutionMode.Batch;

        [Category("Execution")]
        [Description("Maximum retries before failing.")]
        public int MaxRetries { get; set; } = 3;

        [Category("Execution")]
        public bool DryRun { get; set; }

        [Category("Security")]
        [PasswordPropertyText(true)]
        [Description("API secret token used to authenticate.")]
        public string ApiSecretToken { get; set; } = "super-secret-api-token-999";

        [Category("General")]
        [ReadOnly(true)]
        public string RuntimeVersion => "17.1.0";

        [Browsable(false)]
        public string HiddenInternalState { get; set; } = "hidden";
    }

    public static void Run(Action<bool, string> check)
    {
        // 1. Dispatcher sensitivity & registration invariants.
        using var dispatcher = new SsisHostDispatcher();
        check(dispatcher.Methods.Contains(ExtensionInspectHandler.MethodName), "Dispatcher registers ssisHost.extensions.inspect");
        check(dispatcher.Methods.Contains(ExtensionApplyHandler.MethodName), "Dispatcher registers ssisHost.extensions.applyAndValidate");
        check(dispatcher.IsSensitiveRequest(ExtensionInspectHandler.MethodName), "extensions.inspect is SensitiveRequest");
        check(dispatcher.IsSensitiveResponse(ExtensionInspectHandler.MethodName), "extensions.inspect is SensitiveResponse");
        check(dispatcher.IsSensitiveRequest(ExtensionApplyHandler.MethodName), "extensions.applyAndValidate is SensitiveRequest");
        check(dispatcher.IsSensitiveResponse(ExtensionApplyHandler.MethodName), "extensions.applyAndValidate is SensitiveResponse");

        // 2. CLR reflection on synthetic Ace.CodeEditor task: Category, Description, Enum, PasswordPropertyText redaction, Browsable(false) skipped.
        var synthetic = new SyntheticAceCustomTask();
        var (clrProps, usesAce) = ExtensionReflectionCore.ReflectClrObject(synthetic, "Vendor.UI.AceQueryTaskUI");
        check(usesAce, "Detects Ace.CodeEditor custom UI editor");
        check(clrProps.All(p => !string.Equals((string?)p["name"], "HiddenInternalState", StringComparison.Ordinal)), "Skips [Browsable(false)] properties");

        var queryProp = clrProps.FirstOrDefault(p => (string?)p["name"] == "QueryText");
        check(queryProp is not null, "Reflected QueryText property");
        check((string?)queryProp!["editorKind"] == "code", "QueryText classified as code editor");
        check((string?)queryProp["codeLanguage"] == "googlesql", "QueryText auto-detected as googlesql");
        check((queryProp["layoutHint"] as Dictionary<string, object?>)?["controlHint"] as string == "Ace.CodeEditor", "QueryText preserves Ace.CodeEditor controlHint");

        var modeProp = clrProps.FirstOrDefault(p => (string?)p["name"] == "Mode");
        check(modeProp is not null && (string?)modeProp["editorKind"] == "enum", "Enum property classified as enum");
        var stdVals = modeProp!["standardValues"] as List<object?>;
        check(stdVals is not null && stdVals.Count == 3 && stdVals.Contains("Batch"), "Enum standardValues extracted");

        var secretProp = clrProps.FirstOrDefault(p => (string?)p["name"] == "ApiSecretToken");
        check(secretProp is not null, "Reflected ApiSecretToken property");
        check(secretProp!["isSensitive"] is true, "PasswordPropertyText marked isSensitive=true");
        check(secretProp["value"] is null, "Sensitive value redacted to null");
        check(secretProp["hasSecretValue"] is true, "Sensitive hasSecretValue=true reported without leaking secret");
        check((string?)secretProp["editorKind"] == "password", "Sensitive property uses password editorKind");

        var roProp = clrProps.FirstOrDefault(p => (string?)p["name"] == "RuntimeVersion");
        check(roProp is not null && roProp["readOnly"] is true && (string?)roProp["editorKind"] == "readonly", "ReadOnly property marked readOnly");

        // 3. CLR apply + validation + secret scrubbing.
        var clrDiags = ExtensionReflectionCore.ApplyUpdatesToClrObject(
            synthetic,
            new[]
            {
                new ExtensionPropertyUpdate("QueryText", "SELECT 1 FROM `analytics.prod.orders`", false),
                new ExtensionPropertyUpdate("Mode", "Streaming", false),
                new ExtensionPropertyUpdate("MaxRetries", 5L, false),
                new ExtensionPropertyUpdate("RuntimeVersion", "99.0", false),
                new ExtensionPropertyUpdate("MaxRetries", "not-an-int-secret-XYZ", true)
            },
            out var clrChanged);
        check(clrChanged == 3, "Applied 3 valid CLR updates");
        check(synthetic.Mode == SampleExecutionMode.Streaming && synthetic.MaxRetries == 5, "Updated enum and integer properties on CLR object");
        check(clrDiags.Any(d => (string?)d["code"] == "EXT_PROP_READONLY"), "Rejected update to ReadOnly property");
        var invalidDiagMsg = clrDiags.FirstOrDefault(d => (string?)d["code"] == "EXT_PROP_INVALID_VALUE")?["message"] as string ?? string.Empty;
        check(!invalidDiagMsg.Contains("not-an-int-secret-XYZ"), "Scrubbed sensitive value from validation error diagnostic");

        // 4. End-to-end XML inspect & applyAndValidate round-trip (custom Control Flow task + Data Flow component).
        const string sampleXml = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ExecutableType=""Microsoft.Package"" DTS:ObjectName=""PkgCustom"" DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Vendor.BigQueryTask"" DTS:CreationName=""Vendor.BigQueryTask, Vendor.Ssis"" DTS:DTSID=""{AAAA1111-1111-1111-1111-111111111111}"" DTS:ObjectName=""Run BigQuery Extract"" DTS:Description=""Initial desc"" DTS:Disabled=""False"">
      <DTS:ObjectData>
        <BigQueryTaskData DatasetName=""analytics"" TimeoutSeconds=""120"" ApiSecret=""top-secret-dont-leak"">
          <QueryText>SELECT * FROM `proj.ds.sales`
WHERE dt &gt;= '2026-01-01'</QueryText>
        </BigQueryTaskData>
      </DTS:ObjectData>
    </DTS:Executable>
    <DTS:Executable DTS:ExecutableType=""Microsoft.Pipeline"" DTS:DTSID=""{BBBB2222-2222-2222-2222-222222222222}"" DTS:ObjectName=""Data Flow Task"">
      <DTS:ObjectData>
        <pipeline version=""1"">
          <components>
            <component id=""10"" refId=""Package\Data Flow Task\Custom API Source"" name=""Custom API Source"" componentClassID=""Vendor.ApiSource"" UITypeName=""Vendor.UI.Ace.CodeEditor.ApiSourceUI"">
              <properties>
                <property name=""SqlQuery"" dataType=""System.String"" description=""Source SQL query"">SELECT id, name FROM dbo.Customers</property>
                <property name=""ClientSecret"" dataType=""System.String"" encryptionRequired=""true"">my-client-secret-777</property>
              </properties>
            </component>
          </components>
        </pipeline>
      </DTS:ObjectData>
    </DTS:Executable>
  </DTS:Executables>
</DTS:Executable>";

        var b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(sampleXml));
        using var inspectCtx = new RequestContext(1, ExtensionInspectHandler.MethodName, 5000);
        var inspectRes = (Dictionary<string, object?>)dispatcher.DispatchAsync(
            ExtensionInspectHandler.MethodName,
            new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["targetKind"] = "task",
                ["packageXmlBase64"] = b64,
                ["taskId"] = "{AAAA1111-1111-1111-1111-111111111111}"
            },
            inspectCtx).GetAwaiter().GetResult();

        check(inspectRes["ok"] is true, "XML inspect task succeeded");
        var taskProps = (inspectRes["properties"] as List<object?>)!.Cast<Dictionary<string, object?>>().ToList();
        var xmlQuery = taskProps.FirstOrDefault(p => (string?)p["name"] == "QueryText");
        check(xmlQuery is not null && (string?)xmlQuery["editorKind"] == "code" && (string?)xmlQuery["codeLanguage"] == "googlesql", "XML task QueryText detected as googlesql code field");
        var xmlSecret = taskProps.FirstOrDefault(p => (string?)p["name"] == "ApiSecret");
        check(xmlSecret is not null && xmlSecret["isSensitive"] is true && xmlSecret["value"] is null && xmlSecret["hasSecretValue"] is true, "XML task ApiSecret redacted to null");

        using var applyCtx = new RequestContext(2, ExtensionApplyHandler.MethodName, 5000);
        var applyRes = (Dictionary<string, object?>)dispatcher.DispatchAsync(
            ExtensionApplyHandler.MethodName,
            new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["targetKind"] = "task",
                ["packageXmlBase64"] = b64,
                ["taskId"] = "{AAAA1111-1111-1111-1111-111111111111}",
                ["updates"] = new List<object?>
                {
                    new Dictionary<string, object?> { ["name"] = "TimeoutSeconds", ["value"] = 300L },
                    new Dictionary<string, object?> { ["name"] = "QueryText", ["value"] = "SELECT COUNT(*) FROM `proj.ds.sales`" }
                }
            },
            applyCtx).GetAwaiter().GetResult();

        check(applyRes["ok"] is true && applyRes["changed"] is true && (long?)applyRes["changedCount"] == 2L, "XML applyAndValidate applied 2 task updates");
        var updatedXml = (string?)applyRes["updatedXml"] ?? string.Empty;
        check(updatedXml.Contains("TimeoutSeconds=\"300\"") && updatedXml.Contains("SELECT COUNT(*) FROM `proj.ds.sales`"), "Updated XML persisted TimeoutSeconds and QueryText");

        // 5. Data Flow component inspect & Ace.CodeEditor detection + encryptionRequired redaction.
        using var compCtx = new RequestContext(3, ExtensionInspectHandler.MethodName, 5000);
        var compRes = (Dictionary<string, object?>)dispatcher.DispatchAsync(
            ExtensionInspectHandler.MethodName,
            new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["targetKind"] = "component",
                ["packageXmlBase64"] = b64,
                ["taskId"] = "{BBBB2222-2222-2222-2222-222222222222}",
                ["componentId"] = "10"
            },
            compCtx).GetAwaiter().GetResult();
        check(compRes["ok"] is true && compRes["usesAceCodeEditor"] is true, "Data Flow component detected usesAceCodeEditor=true");
        var compProps = (compRes["properties"] as List<object?>)!.Cast<Dictionary<string, object?>>().ToList();
        var compSecret = compProps.FirstOrDefault(p => (string?)p["name"] == "ClientSecret");
        check(compSecret is not null && compSecret["isSensitive"] is true && compSecret["value"] is null, "Component encryptionRequired property redacted");

        // 6. Fail-closed Workspace Trust & DPAPI UserKey refusal.
        var untrustedBlocked = false;
        try
        {
            dispatcher.DispatchAsync(
                ExtensionInspectHandler.MethodName,
                new Dictionary<string, object?> { ["trusted"] = false, ["targetKind"] = "task", ["packageXmlBase64"] = b64, ["taskName"] = "Run BigQuery Extract" },
                inspectCtx).GetAwaiter().GetResult();
        }
        catch (RequestException ex) when (ex.Code == "SSIS_UNTRUSTED_WORKSPACE")
        {
            untrustedBlocked = true;
        }
        check(untrustedBlocked, "extensions.inspect refuses untrusted workspace");

        var userKeyXml = sampleXml.Replace("DTS:ProtectionLevel=\"0\"", "DTS:ProtectionLevel=\"1\"");
        var userKeyBlocked = false;
        try
        {
            dispatcher.DispatchAsync(
                ExtensionInspectHandler.MethodName,
                new Dictionary<string, object?> { ["trusted"] = true, ["targetKind"] = "task", ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeyXml)), ["taskName"] = "Run BigQuery Extract" },
                inspectCtx).GetAwaiter().GetResult();
        }
        catch (RequestException ex) when (ex.Code == "SSIS_UNSUPPORTED_PROTECTION_LEVEL")
        {
            userKeyBlocked = true;
        }
        check(userKeyBlocked, "extensions.inspect fails closed on DPAPI UserKey ProtectionLevel=1");

        // 7. H6: Deeply nested XML fails closed with SSIS_INVALID_PACKAGE (prevents StackOverflowException DoS).
        var deepSb = new StringBuilder();
        for (var i = 0; i < 150; i++) deepSb.Append("<a>");
        for (var i = 0; i < 150; i++) deepSb.Append("</a>");
        var deepBlocked = false;
        try
        {
            ExtensionReflectionCore.Inspect(null, deepSb.ToString(), null, "16.0", "task", null, null, "T", null, null);
        }
        catch (RequestException ex) when (ex.Code == "SSIS_INVALID_PACKAGE")
        {
            deepBlocked = true;
        }
        check(deepBlocked, "H6: deeply nested XML (>128 depth) rejected with SSIS_INVALID_PACKAGE");

        // 8. H6: Password-encrypted package fails closed on ApplyAndValidate without ManagedDTS (no plaintext XML fallback).
        var encXml = sampleXml.Replace("DTS:ProtectionLevel=\"0\"", "DTS:ProtectionLevel=\"2\"");
        var encBlocked = false;
        try
        {
            ExtensionReflectionCore.ApplyAndValidate(
                null,
                encXml,
                "secret-pw",
                "16.0",
                "task",
                "{AAAA1111-1111-1111-1111-111111111111}",
                null,
                "Run BigQuery Extract",
                null,
                null,
                new[] { new ExtensionPropertyUpdate("QueryText", "SELECT 2", false) });
        }
        catch (RequestException ex) when (ex.Code == "SSIS_RUNTIME_MISSING")
        {
            encBlocked = true;
        }
        check(encBlocked, "H6: encrypted package apply fails closed when ManagedDTS is unavailable");

        // 9. M3: Non-leaf XML child element is NOT wiped by scalar InnerText write.
        var nestedXml = sampleXml.Replace(
            "</QueryText>",
            "</QueryText><ComplexConfig><NestedKey>KeepMe</NestedKey></ComplexConfig>");
        var nestedApply = ExtensionReflectionCore.ApplyAndValidate(
            null,
            nestedXml,
            null,
            "16.0",
            "task",
            "{AAAA1111-1111-1111-1111-111111111111}",
            null,
            "Run BigQuery Extract",
            null,
            null,
            new[] { new ExtensionPropertyUpdate("ComplexConfig", "overwrite", false) });
        check((bool)nestedApply["ok"]! == false, "M3: complex XML child element refuses scalar InnerText overwrite");
        var nestedDiags = (List<object?>)nestedApply["diagnostics"]!;
        check(nestedDiags.Count == 1 && (string)((Dictionary<string, object?>)nestedDiags[0]!)["code"]! == "EXT_PROP_COMPLEX_ELEMENT",
            "M3: emits EXT_PROP_COMPLEX_ELEMENT diagnostic for nested XML element");

        // 10. UI-516 (#1744): IsEncryptedPackageXml accurately detects levels 1..4 (numeric/named, attribute & legacy DTS:Property),
        //     <EncryptedData> / <DTS:EncryptedData>, inline Salt+IV, and omitted ProtectionLevel, while allowing 0 and 5 (ServerStorage).
        check(!ExtensionReflectionCore.IsEncryptedPackageXml(sampleXml),
            "UI-516: ProtectionLevel=0 (DontSaveSensitive) is not encrypted");
        check(!ExtensionReflectionCore.IsEncryptedPackageXml(sampleXml.Replace("DTS:ProtectionLevel=\"0\"", "DTS:ProtectionLevel=\"DontSaveSensitive\"")),
            "UI-516: ProtectionLevel=DontSaveSensitive is not encrypted");
        check(!ExtensionReflectionCore.IsEncryptedPackageXml(sampleXml.Replace("DTS:ProtectionLevel=\"0\"", "DTS:ProtectionLevel=\"5\"")),
            "UI-516: ProtectionLevel=5 (ServerStorage) is not encrypted");
        check(!ExtensionReflectionCore.IsEncryptedPackageXml(sampleXml.Replace("DTS:ProtectionLevel=\"0\"", "DTS:ProtectionLevel=\"ServerStorage\"")),
            "UI-516: ProtectionLevel=ServerStorage is not encrypted");
        check(!ExtensionReflectionCore.IsEncryptedPackageXml(
                "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"5\"><DTS:Property DTS:Name=\"Param\" DTS:Sensitive=\"1\"></DTS:Property></DTS:Executable>"),
            "UI-516: ServerStorage (5) with bare DTS:Sensitive=\"1\" and no encrypted payload is not encrypted");
        check(!ExtensionReflectionCore.IsEncryptedPackageXml(
                "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Property DTS:Name=\"ProtectionLevel\">0</DTS:Property></DTS:Executable>"),
            "UI-516: Legacy DTS:Property ProtectionLevel=0 is not encrypted");
        check(!ExtensionReflectionCore.IsEncryptedPackageXml(
                "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Property DTS:Name=\"ProtectionLevel\">5</DTS:Property></DTS:Executable>"),
            "UI-516: Legacy DTS:Property ProtectionLevel=5 (ServerStorage) is not encrypted");
        check(!ExtensionReflectionCore.IsEncryptedPackageXml(
                "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><!-- DTS:ProtectionLevel=\"2\" --></DTS:Executable>"),
            "UI-516: Commented ProtectionLevel=2 inside ProtectionLevel=0 is not treated as encrypted");

        foreach (var encToken in new[]
        {
            "1", "2", "3", "4",
            "EncryptSensitiveWithUserKey", "EncryptSensitiveWithPassword",
            "EncryptAllWithPassword", "EncryptAllWithUserKey"
        })
        {
            var attrXml = sampleXml.Replace("DTS:ProtectionLevel=\"0\"", $"DTS:ProtectionLevel=\"{encToken}\"");
            check(ExtensionReflectionCore.IsEncryptedPackageXml(attrXml),
                $"UI-516: Attribute DTS:ProtectionLevel=\"{encToken}\" detected as encrypted");

            var legacyXml = $"<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Property DTS:Name=\"ProtectionLevel\">{encToken}</DTS:Property></DTS:Executable>";
            check(ExtensionReflectionCore.IsEncryptedPackageXml(legacyXml),
                $"UI-516: Legacy DTS:Property ProtectionLevel={encToken} detected as encrypted");
        }

        check(ExtensionReflectionCore.IsEncryptedPackageXml(
                "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"OmittedProt\" />"),
            "UI-516: Omitted ProtectionLevel defaults to EncryptSensitiveWithUserKey (encrypted)");
        check(ExtensionReflectionCore.IsEncryptedPackageXml(
                "<EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>abc</CipherValue></CipherData></EncryptedData>"),
            "UI-516: Root <EncryptedData> detected as encrypted");
        check(ExtensionReflectionCore.IsEncryptedPackageXml(
                "<DTS:EncryptedData xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><CipherData><CipherValue>abc</CipherValue></CipherData></DTS:EncryptedData>"),
            "UI-516: Prefixed root <DTS:EncryptedData> detected as encrypted");
        check(ExtensionReflectionCore.IsEncryptedPackageXml(
                "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><DTS:Property DTS:Name=\"P\"><DTS:EncryptedData /></DTS:Property></DTS:Executable>"),
            "UI-516: Nested prefixed <DTS:EncryptedData> inside ProtectionLevel=0 detected as encrypted");
        check(ExtensionReflectionCore.IsEncryptedPackageXml(
                "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"5\"><DTS:Property DTS:Name=\"P\" DTS:Salt=\"AAAA\" DTS:IV=\"BBBB\">CIPHER</DTS:Property></DTS:Executable>"),
            "UI-516: Inline Salt+IV inside ServerStorage (5) detected as encrypted");
        check(ExtensionReflectionCore.IsEncryptedPackageXml(
                "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Property DTS:Name=\"ProtectionLevel\" DTS:Salt=\"AAAA\" DTS:IV=\"BBBB\">0</DTS:Property></DTS:Executable>"),
            "UI-516: Inline Salt+IV on legacy ProtectionLevel property element detected as encrypted");
        check(ExtensionReflectionCore.IsEncryptedPackageXml("<DTS:Executable broken"),
            "UI-516: Malformed XML fails closed as encrypted");

        // End-to-end ApplyAndValidate: ServerStorage (5) succeeds without ManagedDTS, while ProtectionLevel="1" and nested <DTS:EncryptedData> fail closed!
        var serverStorageXml = sampleXml.Replace("DTS:ProtectionLevel=\"0\"", "DTS:ProtectionLevel=\"5\"");
        var ssApply = ExtensionReflectionCore.ApplyAndValidate(
            null,
            serverStorageXml,
            null,
            "16.0",
            "task",
            "{AAAA1111-1111-1111-1111-111111111111}",
            null,
            "Run BigQuery Extract",
            null,
            null,
            new[] { new ExtensionPropertyUpdate("TimeoutSeconds", 240L, false) });
        check(ssApply["ok"] is true && ssApply["changed"] is true,
            "UI-516: ApplyAndValidate permits unencrypted ServerStorage (ProtectionLevel=5) without ManagedDTS");

        var prot1ApplyBlocked = false;
        try
        {
            ExtensionReflectionCore.ApplyAndValidate(
                null,
                sampleXml.Replace("DTS:ProtectionLevel=\"0\"", "DTS:ProtectionLevel=\"1\""),
                null,
                "16.0",
                "task",
                "{AAAA1111-1111-1111-1111-111111111111}",
                null,
                "Run BigQuery Extract",
                null,
                null,
                new[] { new ExtensionPropertyUpdate("TimeoutSeconds", 240L, false) });
        }
        catch (RequestException ex) when (ex.Code == "SSIS_RUNTIME_MISSING")
        {
            prot1ApplyBlocked = true;
        }
        check(prot1ApplyBlocked, "UI-516: ApplyAndValidate fails closed on ProtectionLevel=1 without ManagedDTS");

        var dtsEncApplyBlocked = false;
        try
        {
            var prefixedNestedXml = sampleXml.Replace("</DTS:Executables>", "</DTS:Executables><DTS:Property DTS:Name=\"Secret\"><DTS:EncryptedData /></DTS:Property>");
            ExtensionReflectionCore.ApplyAndValidate(
                null,
                prefixedNestedXml,
                null,
                "16.0",
                "task",
                "{AAAA1111-1111-1111-1111-111111111111}",
                null,
                "Run BigQuery Extract",
                null,
                null,
                new[] { new ExtensionPropertyUpdate("TimeoutSeconds", 240L, false) });
        }
        catch (RequestException ex) when (ex.Code == "SSIS_RUNTIME_MISSING")
        {
            dtsEncApplyBlocked = true;
        }
        check(dtsEncApplyBlocked, "UI-516: ApplyAndValidate fails closed on prefixed <DTS:EncryptedData> without ManagedDTS");
    }
}
