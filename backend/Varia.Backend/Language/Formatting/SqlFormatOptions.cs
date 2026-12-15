using System.Text.Json;

namespace Varia.Backend.Language.Formatting;

internal enum SqlFormatDialect
{
    Tsql,
    BigQuery
}

internal sealed record FormatEnabledClasses(
    bool Layout = true,
    bool Casing = true,
    bool Normalize = true,
    bool Rewrite = true)
{
    public bool AllOff => !Layout && !Casing && !Normalize && !Rewrite;
}

internal sealed record FormatBehaviorOptions(
    string ParseFailurePolicy = "skipStatement",
    bool VerifyFormattingOutput = true,
    bool LintOnlyMode = false,
    bool ConfirmRewriteDiff = false,
    bool FormatOnSave = false,
    bool FormatOnPaste = false,
    bool FormatOnExecute = false,
    bool TrimTrailingWhitespace = true,
    bool InsertFinalNewline = true,
    string LineEndings = "preserve");

internal sealed record CommaPosContextsOptions(
    string Select = "inherit",
    string InList = "inherit",
    string Ddl = "inherit",
    string FnArgs = "inherit",
    string Values = "inherit",
    string Set = "inherit",
    string ProcParams = "inherit",
    string Struct = "inherit",
    string Options = "inherit",
    string Except = "inherit");

internal sealed record IdentCaseTargetsOptions(
    bool Tables = true,
    bool Columns = true,
    bool Schemas = true);

/// <summary>
/// Immutable, dialect-resolved SQL formatting options mirroring <c>src/shared/formatting/schema.ts</c>.
/// Every per-dialect split value (<c>{ tsql, bq }</c>) is resolved for the target <see cref="Dialect"/>.
/// </summary>
internal sealed record SqlFormatResolvedOptions
{
    public const int CurrentSchemaVersion = 1;

    public required SqlFormatDialect Dialect { get; init; }
    public int BaseVersion { get; init; } = CurrentSchemaVersion;

    // Section 2: Line Width, Indent & Blank Lines
    public string MaxLineWidthMode { get; init; } = "fixed";
    public int MaxLineWidth { get; init; } = 100;
    public string IndentStyle { get; init; } = "spaces";
    public int IndentSize { get; init; } = 4;
    public int TabWidth { get; init; } = 4;
    public string ContinuationIndentMode { get; init; } = "sameAsIndent";
    public int ContinuationIndentSize { get; init; } = 4;
    public bool IndentBlocks { get; init; } = true;
    public bool IndentCase { get; init; } = true;
    public bool IndentDdlCols { get; init; } = true;
    public bool IndentProcParams { get; init; } = true;
    public string ShortStatementInline { get; init; } = "preserve";
    public int ShortStatementMaxChars { get; init; } = 60;
    public int BlankBetweenStatements { get; init; } = 1;
    public int MaxBlankLines { get; init; } = 1;
    public int BlankBetweenCtes { get; init; } = 1;
    public int BlankBeforeGo { get; init; } = 1;
    public int BlankAfterGo { get; init; } = 1;
    public bool PreserveSelectBlankLines { get; init; } = true;

    // Section 3: Casing [C]
    public string KwCase { get; init; } = "upper";
    public string InsertedKwCase { get; init; } = "matchPrevailing";
    public IReadOnlyDictionary<string, string> KwCaseOverrides { get; init; } = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    public string TypeCase { get; init; } = "lower";
    public string FnCase { get; init; } = "upper";
    public string FnLikeKwCase { get; init; } = "followKw";
    public string LiteralCase { get; init; } = "upper";
    public string AsCase { get; init; } = "followKw";
    public string SysFnCase { get; init; } = "upper";
    public string VarCase { get; init; } = "matchDeclaration";
    public string HexLiteralCase { get; init; } = "preserve";
    public string ExponentCase { get; init; } = "preserve";

    // Section 4: Alignment & River
    public string ClauseAlign { get; init; } = "left";
    public string RiverAnchor { get; init; } = "longestPhrase";
    public bool RiverIncludeJoins { get; init; } = true;
    public int MaxAlignmentPadding { get; init; } = 28;
    public string AlignOutlierPolicy { get; init; } = "outlierOptsOut";
    public bool AlignAs { get; init; }
    public bool AlignEquals { get; init; }
    public bool AlignOnEquals { get; init; }
    public bool AlignDdl { get; init; } = true;
    public bool AlignCaseThen { get; init; }
    public bool AlignTrailComments { get; init; }

    // Section 5: SELECT, FROM & JOINs
    public string ColLayout { get; init; } = "alwaysBreak";
    public int ColBreakOverN { get; init; } = 3;
    public string CteColLayout { get; init; } = "alwaysBreak";
    public string CommaPos { get; init; } = "trailing";
    public CommaPosContextsOptions CommaPosContexts { get; init; } = new();
    public bool NlAfterSelect { get; init; } = true;
    public string SelectFirstColAlign { get; init; } = "indent";
    public string ColAliasAs { get; init; } = "always";
    public string TableAliasAs { get; init; } = "preserve";
    public string JoinInner { get; init; } = "explicit";
    public string JoinOuter { get; init; } = "omit";
    public bool IndentJoin { get; init; }
    public string NlBeforeOn { get; init; } = "off";
    public bool ShortOnInline { get; init; } = true;
    public string OnPredicateLayout { get; init; } = "inlineIfFits";
    public string ApplyLayout { get; init; } = "sameAsJoin";
    public int SetOpBlankLines { get; init; } = 1;
    public string DistinctTopPlacement { get; init; } = "sameLine";
    public string SubqueryParenStyle { get; init; } = "sameLine";

    // Section 6: WHERE, HAVING & QUALIFY
    public string WhereAnchor { get; init; } = "preserve";
    public string AnchorSpacing { get; init; } = "spaced";
    public string WhereAnchorOrPolicy { get; init; } = "parenthesize";
    public string WhereAnchorScope { get; init; } = "selectOnly";
    public string HavingAnchor { get; init; } = "preserve";
    public string QualifyAnchor { get; init; } = "preserve";
    public string BoolPos { get; init; } = "before";
    public string AndBreakPolicy { get; init; } = "alwaysBreak";
    public string OrBreakPolicy { get; init; } = "alwaysBreak";
    public string ParenOrLayout { get; init; } = "inlineIfFits";
    public bool IndentBool { get; init; } = true;
    public bool ShortWhereInline { get; init; } = true;
    public string OpSpacing { get; init; } = "spaced";
    public string OpSpacingComparison { get; init; } = "inherit";
    public string OpSpacingArithmetic { get; init; } = "inherit";
    public string OpSpacingAssignment { get; init; } = "inherit";
    public string OpSpacingConcat { get; init; } = "inherit";
    public string CommaSpacing { get; init; } = "afterOnly";
    public string BetweenInline { get; init; } = "keepInline";

    // Section 7: Identifiers, Qualification & Operators
    public string QualifyColumns { get; init; } = "preserve";
    public bool QualifySingleTableExempt { get; init; } = true;
    public bool QualifyExpandStarPrefix { get; init; }
    public string AutoGenAliases { get; init; } = "preserve";
    public string QualifyDefaultSchema { get; init; } = "preserve";
    public string IdentCase { get; init; } = "preserve";
    public IdentCaseTargetsOptions IdentCaseTargets { get; init; } = new();
    public string InequalityOp { get; init; } = "<>";

    // Section 8: Statements, CTEs, CASE, Windows & Terminators
    public string InListLayout { get; init; } = "fill";
    public int InListBreakOverN { get; init; } = 5;
    public string WindowLayout { get; init; } = "inlineIfFits";
    public string GroupOrderLayout { get; init; } = "inlineIfFits";
    public int GroupOrderBreakOverN { get; init; } = 3;
    public string ExplicitAsc { get; init; } = "preserve";
    public bool InlineShortCase { get; init; } = true;
    public int CaseInlineMaxChars { get; init; } = 60;
    public string CaseWhenAlign { get; init; } = "indent";
    public string CteAsPlacement { get; init; } = "sameLine";
    public string InsertColLayout { get; init; } = "inlineIfFits";
    public string InsertValuesLayout { get; init; } = "inlineIfFits";
    public string UpdateSetLayout { get; init; } = "onePerLine";
    public string DdlOpenParen { get; init; } = "sameLine";
    public string DdlConstraintLayout { get; init; } = "preserve";
    public string MergeLayout { get; init; } = "standard";
    public string Semicolons { get; init; } = "always";
    public string ParenSpace { get; init; } = "none";
    public string FnParenSpace { get; init; } = "none";
    public string KwBeforeParenSpace { get; init; } = "spaced";

    // Section 9: T-SQL Specific
    public string SqlBrackets { get; init; } = "preserve";
    public bool BracketSchema { get; init; } = true;
    public bool BracketTableCol { get; init; } = true;
    public bool BracketAlias { get; init; }
    public string ColAliasStyle { get; init; } = "preserve";
    public string TopParens { get; init; } = "always";
    public string SemicolonWith { get; init; } = "onlyWhenPreviousUnterminated";
    public string NolockWith { get; init; } = "addWith";
    public string TsqlSynProc { get; init; } = "procedure";
    public string TsqlSynTran { get; init; } = "transaction";
    public string TsqlSynExec { get; init; } = "preserve";
    public string ForceBeginEnd { get; init; } = "preserve";
    public string TsqlOptionClauseLayout { get; init; } = "newLine";
    public bool TsqlProcParamAlign { get; init; } = true;
    public string GoCase { get; init; } = "upper";
    public string NestedBlockComments { get; init; } = "preserve";
    public bool LintVarcharWithoutLength { get; init; } = true;
    public bool LintUnicodePrefix { get; init; }

    // Section 10: BigQuery Specific & Comments
    public string BqBackticks { get; init; } = "preserve";
    public string BqPipeLayout { get; init; } = "alwaysBreak";
    public int BqPipeBreakOverN { get; init; } = 2;
    public bool BqPipeIndent { get; init; }
    public string BqTrailingComma { get; init; } = "preserve";
    public string BqHashComments { get; init; } = "preserve";
    public string BqStringQuotes { get; init; } = "preserve";
    public string BqTypeAliases { get; init; } = "preserve";
    public string BqStructLayout { get; init; } = "inlineIfFits";
    public string BqDdlOptionsLayout { get; init; } = "inlineIfFits";
    public string BqExceptLayout { get; init; } = "inlineIfFits";
    public string BqUnnestOffsetLayout { get; init; } = "sameLine";
    public bool NormCommentSpace { get; init; } = true;
    public int TrailCommentGap { get; init; } = 2;
    public bool CommentWrapAtWidth { get; init; }
    public string CommentStyle { get; init; } = "preserve";

    public static SqlFormatResolvedOptions Defaults(SqlFormatDialect dialect) => new()
    {
        Dialect = dialect,
        TypeCase = dialect == SqlFormatDialect.BigQuery ? "upper" : "lower",
        InequalityOp = dialect == SqlFormatDialect.BigQuery ? "preserve" : "<>"
    };

    public int EffectiveMaxLineWidth(int? editorRulerColumn = null) => MaxLineWidthMode switch
    {
        "off" => 0,
        "editorRuler" => Math.Clamp(editorRulerColumn ?? MaxLineWidth, 40, 240),
        _ => Math.Clamp(MaxLineWidth, 40, 240)
    };

    public bool EffectiveUseTabs(bool? editorInsertSpaces = null) => IndentStyle switch
    {
        "tabs" => true,
        "spaces" => false,
        "useEditor" => editorInsertSpaces.HasValue && !editorInsertSpaces.Value,
        _ => false
    };

    public int EffectiveIndentSize(int? editorIndentSize = null) => IndentStyle == "useEditor" && editorIndentSize.HasValue
        ? Math.Clamp(editorIndentSize.Value, 1, 8)
        : Math.Clamp(IndentSize, 1, 8);

    public int EffectiveContinuationIndent(int? editorIndentSize = null) => ContinuationIndentMode == "custom"
        ? Math.Clamp(ContinuationIndentSize, 0, 8)
        : EffectiveIndentSize(editorIndentSize);
}

internal static class SqlFormatOptionsParser
{
    private static readonly HashSet<string> BehaviorKeys = new(StringComparer.Ordinal)
    {
        "parseFailurePolicy", "verifyFormattingOutput", "lintOnlyMode", "confirmRewriteDiff",
        "formatOnSave", "formatOnPaste", "formatOnExecute",
        "trimTrailingWhitespace", "insertFinalNewline", "lineEndings"
    };

    private static readonly string[] CanonicalLayouts = ["preserve", "inline", "inlineIfFits", "breakOverN", "respectFirstBreak", "alwaysBreak"];
    private static readonly string[] FillableLayouts = ["preserve", "inline", "inlineIfFits", "breakOverN", "respectFirstBreak", "alwaysBreak", "fill"];
    private static readonly string[] AnchorModes = ["preserve", "removeExisting", "1=1", "TRUE"];
    private static readonly string[] CommaPositions = ["preserve", "trailing", "leading"];
    private static readonly string[] CommaContextOverrides = ["inherit", "preserve", "trailing", "leading"];
    private static readonly string[] OpSpacings = ["preserve", "spaced", "compact"];
    private static readonly string[] OpSpacingOverrides = ["inherit", "preserve", "spaced", "compact"];
    private static readonly string[] CaseModes4 = ["preserve", "upper", "lower", "capitalize"];
    private static readonly string[] CaseModes3 = ["preserve", "upper", "lower"];

    public static FormatEnabledClasses ParseEnabledClasses(JsonElement? element)
    {
        if (element is null || element.Value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
            return new FormatEnabledClasses();
        if (element.Value.ValueKind != JsonValueKind.Object)
            throw new RequestException("INVALID_PARAMS", "enabledClasses must be an object.");

        bool layout = true, casing = true, normalize = true, rewrite = true;
        foreach (var prop in element.Value.EnumerateObject())
        {
            var val = RequireBool(prop.Value, $"enabledClasses.{prop.Name}");
            switch (prop.Name)
            {
                case "layout": layout = val; break;
                case "casing": casing = val; break;
                case "normalize": normalize = val; break;
                case "rewrite": rewrite = val; break;
                default:
                    throw new RequestException("INVALID_PARAMS", $"Unknown enabledClasses property '{prop.Name}'.");
            }
        }
        return new FormatEnabledClasses(layout, casing, normalize, rewrite);
    }

    public static FormatBehaviorOptions ParseBehavior(JsonElement? element)
    {
        var result = new FormatBehaviorOptions();
        if (element is null || element.Value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
            return result;
        if (element.Value.ValueKind != JsonValueKind.Object)
            throw new RequestException("INVALID_PARAMS", "behavior must be an object.");

        foreach (var prop in element.Value.EnumerateObject())
        {
            result = prop.Name switch
            {
                "parseFailurePolicy" => result with { ParseFailurePolicy = RequireEnum(prop.Value, "behavior.parseFailurePolicy", ["skipStatement", "casingOnly", "abort"]) },
                "verifyFormattingOutput" => result with { VerifyFormattingOutput = RequireBool(prop.Value, "behavior.verifyFormattingOutput") },
                "lintOnlyMode" => result with { LintOnlyMode = RequireBool(prop.Value, "behavior.lintOnlyMode") },
                "confirmRewriteDiff" => result with { ConfirmRewriteDiff = RequireBool(prop.Value, "behavior.confirmRewriteDiff") },
                "formatOnSave" => result with { FormatOnSave = RequireBool(prop.Value, "behavior.formatOnSave") },
                "formatOnPaste" => result with { FormatOnPaste = RequireBool(prop.Value, "behavior.formatOnPaste") },
                "formatOnExecute" => result with { FormatOnExecute = RequireBool(prop.Value, "behavior.formatOnExecute") },
                "trimTrailingWhitespace" => result with { TrimTrailingWhitespace = RequireBool(prop.Value, "behavior.trimTrailingWhitespace") },
                "insertFinalNewline" => result with { InsertFinalNewline = RequireBool(prop.Value, "behavior.insertFinalNewline") },
                "lineEndings" => result with { LineEndings = RequireEnum(prop.Value, "behavior.lineEndings", ["preserve", "lf", "crlf"]) },
                _ => throw new RequestException("INVALID_PARAMS", $"Unknown formatting behavior property '{prop.Name}'.")
            };
        }
        return result;
    }

    public static SqlFormatResolvedOptions ParseOptions(SqlFormatDialect dialect, JsonElement? element, int? baseVersion = null)
    {
        var effectiveBaseVersion = baseVersion ?? SqlFormatResolvedOptions.CurrentSchemaVersion;
        if (effectiveBaseVersion is < 0 or > 100)
            throw new RequestException("INVALID_PARAMS", "baseVersion must be between 0 and 100.");

        var opts = SqlFormatResolvedOptions.Defaults(dialect) with { BaseVersion = effectiveBaseVersion };
        var overriddenKeys = new HashSet<string>(StringComparer.Ordinal);
        if (element is not null && element.Value.ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined))
        {
            if (element.Value.ValueKind != JsonValueKind.Object)
                throw new RequestException("INVALID_PARAMS", "options must be an object.");

            foreach (var prop in element.Value.EnumerateObject())
            {
                if (BehaviorKeys.Contains(prop.Name))
                    throw new RequestException("INVALID_PARAMS", $"Engine behavior option '{prop.Name}' is not permitted inside style options.");
                overriddenKeys.Add(prop.Name);

                opts = prop.Name switch
            {
                // Section 2
                "maxLineWidthMode" => opts with { MaxLineWidthMode = ResolveEnum(prop.Value, dialect, prop.Name, ["fixed", "editorRuler", "off"]) },
                "maxLineWidth" => opts with { MaxLineWidth = ResolveInt(prop.Value, dialect, prop.Name, 40, 240) },
                "indentStyle" => opts with { IndentStyle = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "spaces", "tabs", "useEditor"]) },
                "indentSize" => opts with { IndentSize = ResolveInt(prop.Value, dialect, prop.Name, 1, 8) },
                "tabWidth" => opts with { TabWidth = ResolveInt(prop.Value, dialect, prop.Name, 1, 8) },
                "continuationIndentMode" => opts with { ContinuationIndentMode = ResolveEnum(prop.Value, dialect, prop.Name, ["sameAsIndent", "custom"]) },
                "continuationIndentSize" => opts with { ContinuationIndentSize = ResolveInt(prop.Value, dialect, prop.Name, 0, 8) },
                "indentBlocks" => opts with { IndentBlocks = ResolveBool(prop.Value, dialect, prop.Name) },
                "indentCase" => opts with { IndentCase = ResolveBool(prop.Value, dialect, prop.Name) },
                "indentDdlCols" => opts with { IndentDdlCols = ResolveBool(prop.Value, dialect, prop.Name) },
                "indentProcParams" => opts with { IndentProcParams = ResolveBool(prop.Value, dialect, prop.Name) },
                "shortStatementInline" => opts with { ShortStatementInline = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "never", "inlineIfFits"]) },
                "shortStatementMaxChars" => opts with { ShortStatementMaxChars = ResolveInt(prop.Value, dialect, prop.Name, 20, 240) },
                "blankBetweenStatements" => opts with { BlankBetweenStatements = ResolveInt(prop.Value, dialect, prop.Name, 0, 3) },
                "maxBlankLines" => opts with { MaxBlankLines = ResolveInt(prop.Value, dialect, prop.Name, 0, 5) },
                "blankBetweenCtes" => opts with { BlankBetweenCtes = ResolveInt(prop.Value, dialect, prop.Name, 0, 2) },
                "blankBeforeGo" => opts with { BlankBeforeGo = RequireInt(prop.Value, prop.Name, 0, 2) },
                "blankAfterGo" => opts with { BlankAfterGo = RequireInt(prop.Value, prop.Name, 0, 2) },
                "preserveSelectBlankLines" => opts with { PreserveSelectBlankLines = ResolveBool(prop.Value, dialect, prop.Name) },

                // Section 3
                "kwCase" => opts with { KwCase = ResolveEnum(prop.Value, dialect, prop.Name, CaseModes4) },
                "insertedKwCase" => opts with { InsertedKwCase = ResolveEnum(prop.Value, dialect, prop.Name, ["matchPrevailing", "upper", "lower", "capitalize"]) },
                "kwCaseOverrides" => opts with { KwCaseOverrides = ParseKwCaseOverrides(prop.Value) },
                "typeCase" => opts with { TypeCase = ResolveEnum(prop.Value, dialect, prop.Name, CaseModes3) },
                "fnCase" => opts with { FnCase = ResolveEnum(prop.Value, dialect, prop.Name, CaseModes4) },
                "fnLikeKwCase" => opts with { FnLikeKwCase = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "followKw", "followFn", "upper", "lower"]) },
                "literalCase" => opts with { LiteralCase = ResolveEnum(prop.Value, dialect, prop.Name, CaseModes3) },
                "asCase" => opts with { AsCase = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "followKw", "upper", "lower"]) },
                "sysFnCase" => opts with { SysFnCase = RequireEnum(prop.Value, prop.Name, CaseModes3) },
                "varCase" => opts with { VarCase = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "matchDeclaration", "lower", "upper"]) },
                "hexLiteralCase" => opts with { HexLiteralCase = ResolveEnum(prop.Value, dialect, prop.Name, CaseModes3) },
                "exponentCase" => opts with { ExponentCase = ResolveEnum(prop.Value, dialect, prop.Name, CaseModes3) },

                // Section 4
                "clauseAlign" => opts with { ClauseAlign = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "left", "river", "riverIndent"]) },
                "riverAnchor" => opts with { RiverAnchor = ResolveEnum(prop.Value, dialect, prop.Name, ["firstKeyword", "longestPhrase"]) },
                "riverIncludeJoins" => opts with { RiverIncludeJoins = ResolveBool(prop.Value, dialect, prop.Name) },
                "maxAlignmentPadding" => opts with { MaxAlignmentPadding = ResolveInt(prop.Value, dialect, prop.Name, 8, 60) },
                "alignOutlierPolicy" => opts with { AlignOutlierPolicy = ResolveEnum(prop.Value, dialect, prop.Name, ["outlierOptsOut", "unalignGroup"]) },
                "alignAs" => opts with { AlignAs = ResolveBool(prop.Value, dialect, prop.Name) },
                "alignEquals" => opts with { AlignEquals = ResolveBool(prop.Value, dialect, prop.Name) },
                "alignOnEquals" => opts with { AlignOnEquals = ResolveBool(prop.Value, dialect, prop.Name) },
                "alignDdl" => opts with { AlignDdl = ResolveBool(prop.Value, dialect, prop.Name) },
                "alignCaseThen" => opts with { AlignCaseThen = ResolveBool(prop.Value, dialect, prop.Name) },
                "alignTrailComments" => opts with { AlignTrailComments = ResolveBool(prop.Value, dialect, prop.Name) },

                // Section 5
                "colLayout" => opts with { ColLayout = ResolveEnum(prop.Value, dialect, prop.Name, CanonicalLayouts) },
                "colBreakOverN" => opts with { ColBreakOverN = ResolveInt(prop.Value, dialect, prop.Name, 1, 20) },
                "cteColLayout" => opts with { CteColLayout = ResolveEnum(prop.Value, dialect, prop.Name, CanonicalLayouts) },
                "commaPos" => opts with { CommaPos = ResolveEnum(prop.Value, dialect, prop.Name, CommaPositions) },
                "commaPosContexts" => opts with { CommaPosContexts = ParseCommaContexts(prop.Value) },
                "nlAfterSelect" => opts with { NlAfterSelect = ResolveBool(prop.Value, dialect, prop.Name) },
                "selectFirstColAlign" => opts with { SelectFirstColAlign = ResolveEnum(prop.Value, dialect, prop.Name, ["indent", "afterKeyword"]) },
                "colAliasAs" => opts with { ColAliasAs = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "always", "omit"]) },
                "tableAliasAs" => opts with { TableAliasAs = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "always", "omit"]) },
                "joinInner" => opts with { JoinInner = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "explicit", "implicit"]) },
                "joinOuter" => opts with { JoinOuter = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "explicit", "omit"]) },
                "indentJoin" => opts with { IndentJoin = ResolveBool(prop.Value, dialect, prop.Name) },
                "nlBeforeOn" => opts with { NlBeforeOn = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "on", "off"]) },
                "shortOnInline" => opts with { ShortOnInline = ResolveBool(prop.Value, dialect, prop.Name) },
                "onPredicateLayout" => opts with { OnPredicateLayout = ResolveEnum(prop.Value, dialect, prop.Name, CanonicalLayouts) },
                "applyLayout" => opts with { ApplyLayout = RequireEnum(prop.Value, prop.Name, ["preserve", "sameAsJoin", "alwaysBreak"]) },
                "setOpBlankLines" => opts with { SetOpBlankLines = ResolveInt(prop.Value, dialect, prop.Name, 0, 2) },
                "distinctTopPlacement" => opts with { DistinctTopPlacement = ResolveEnum(prop.Value, dialect, prop.Name, ["sameLine", "breakAfter"]) },
                "subqueryParenStyle" => opts with { SubqueryParenStyle = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "sameLine", "newLine"]) },

                // Section 6
                "whereAnchor" => opts with { WhereAnchor = ResolveEnum(prop.Value, dialect, prop.Name, AnchorModes) },
                "anchorSpacing" => opts with { AnchorSpacing = ResolveEnum(prop.Value, dialect, prop.Name, ["spaced", "compact"]) },
                "whereAnchorOrPolicy" => opts with { WhereAnchorOrPolicy = ResolveEnum(prop.Value, dialect, prop.Name, ["parenthesize", "skip"]) },
                "whereAnchorScope" => opts with { WhereAnchorScope = ResolveEnum(prop.Value, dialect, prop.Name, ["selectOnly", "allDml"]) },
                "havingAnchor" => opts with { HavingAnchor = ResolveEnum(prop.Value, dialect, prop.Name, AnchorModes) },
                "qualifyAnchor" => opts with { QualifyAnchor = RequireEnum(prop.Value, prop.Name, AnchorModes) },
                "boolPos" => opts with { BoolPos = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "before", "after"]) },
                "andBreakPolicy" => opts with { AndBreakPolicy = ResolveEnum(prop.Value, dialect, prop.Name, CanonicalLayouts) },
                "orBreakPolicy" => opts with { OrBreakPolicy = ResolveEnum(prop.Value, dialect, prop.Name, CanonicalLayouts) },
                "parenOrLayout" => opts with { ParenOrLayout = ResolveEnum(prop.Value, dialect, prop.Name, CanonicalLayouts) },
                "indentBool" => opts with { IndentBool = ResolveBool(prop.Value, dialect, prop.Name) },
                "shortWhereInline" => opts with { ShortWhereInline = ResolveBool(prop.Value, dialect, prop.Name) },
                "opSpacing" => opts with { OpSpacing = ResolveEnum(prop.Value, dialect, prop.Name, OpSpacings) },
                "opSpacingComparison" => opts with { OpSpacingComparison = ResolveEnum(prop.Value, dialect, prop.Name, OpSpacingOverrides) },
                "opSpacingArithmetic" => opts with { OpSpacingArithmetic = ResolveEnum(prop.Value, dialect, prop.Name, OpSpacingOverrides) },
                "opSpacingAssignment" => opts with { OpSpacingAssignment = ResolveEnum(prop.Value, dialect, prop.Name, OpSpacingOverrides) },
                "opSpacingConcat" => opts with { OpSpacingConcat = ResolveEnum(prop.Value, dialect, prop.Name, OpSpacingOverrides) },
                "commaSpacing" => opts with { CommaSpacing = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "afterOnly", "none"]) },
                "betweenInline" => opts with { BetweenInline = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "keepInline", "breakAndIndent"]) },

                // Section 7
                "qualifyColumns" => opts with { QualifyColumns = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "qualify"]) },
                "qualifySingleTableExempt" => opts with { QualifySingleTableExempt = ResolveBool(prop.Value, dialect, prop.Name) },
                "qualifyExpandStarPrefix" => opts with { QualifyExpandStarPrefix = ResolveBool(prop.Value, dialect, prop.Name) },
                "autoGenAliases" => opts with { AutoGenAliases = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "initials", "firstLetter"]) },
                "qualifyDefaultSchema" => opts with { QualifyDefaultSchema = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "connectionDefault"]) },
                "identCase" => opts with { IdentCase = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "lower", "upper", "matchCatalog"]) },
                "identCaseTargets" => opts with { IdentCaseTargets = ParseIdentCaseTargets(prop.Value) },
                "inequalityOp" => opts with { InequalityOp = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "<>", "!="]) },

                // Section 8
                "inListLayout" => opts with { InListLayout = ResolveEnum(prop.Value, dialect, prop.Name, FillableLayouts) },
                "inListBreakOverN" => opts with { InListBreakOverN = ResolveInt(prop.Value, dialect, prop.Name, 1, 50) },
                "windowLayout" => opts with { WindowLayout = ResolveEnum(prop.Value, dialect, prop.Name, CanonicalLayouts) },
                "groupOrderLayout" => opts with { GroupOrderLayout = ResolveEnum(prop.Value, dialect, prop.Name, CanonicalLayouts) },
                "groupOrderBreakOverN" => opts with { GroupOrderBreakOverN = ResolveInt(prop.Value, dialect, prop.Name, 1, 20) },
                "explicitAsc" => opts with { ExplicitAsc = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "always", "omit"]) },
                "inlineShortCase" => opts with { InlineShortCase = ResolveBool(prop.Value, dialect, prop.Name) },
                "caseInlineMaxChars" => opts with { CaseInlineMaxChars = ResolveInt(prop.Value, dialect, prop.Name, 20, 200) },
                "caseWhenAlign" => opts with { CaseWhenAlign = ResolveEnum(prop.Value, dialect, prop.Name, ["indent", "alignWithCase"]) },
                "cteAsPlacement" => opts with { CteAsPlacement = ResolveEnum(prop.Value, dialect, prop.Name, ["sameLine", "newLine"]) },
                "insertColLayout" => opts with { InsertColLayout = ResolveEnum(prop.Value, dialect, prop.Name, CanonicalLayouts) },
                "insertValuesLayout" => opts with { InsertValuesLayout = ResolveEnum(prop.Value, dialect, prop.Name, FillableLayouts) },
                "updateSetLayout" => opts with { UpdateSetLayout = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "onePerLine", "inlineIfFits", "inlineIfSingle"]) },
                "ddlOpenParen" => opts with { DdlOpenParen = ResolveEnum(prop.Value, dialect, prop.Name, ["sameLine", "newLine"]) },
                "ddlConstraintLayout" => opts with { DdlConstraintLayout = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "inline", "newLine"]) },
                "mergeLayout" => opts with { MergeLayout = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "standard", "compact"]) },
                "semicolons" => opts with { Semicolons = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "always", "onlyWhereRequired", "finalOptional"]) },
                "parenSpace" => opts with { ParenSpace = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "none", "inside"]) },
                "fnParenSpace" => opts with { FnParenSpace = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "none", "before"]) },
                "kwBeforeParenSpace" => opts with { KwBeforeParenSpace = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "spaced", "compact"]) },

                // Section 9: T-SQL
                "sqlBrackets" => opts with { SqlBrackets = RequireEnum(prop.Value, prop.Name, ["preserve", "always", "strip"]) },
                "bracketSchema" => opts with { BracketSchema = RequireBool(prop.Value, prop.Name) },
                "bracketTableCol" => opts with { BracketTableCol = RequireBool(prop.Value, prop.Name) },
                "bracketAlias" => opts with { BracketAlias = RequireBool(prop.Value, prop.Name) },
                "colAliasStyle" => opts with { ColAliasStyle = RequireEnum(prop.Value, prop.Name, ["preserve", "asRight", "equalsLeft"]) },
                "topParens" => opts with { TopParens = RequireEnum(prop.Value, prop.Name, ["preserve", "always"]) },
                "semicolonWith" => opts with { SemicolonWith = RequireEnum(prop.Value, prop.Name, ["onlyWhenPreviousUnterminated", "always", "never"]) },
                "nolockWith" => opts with { NolockWith = RequireEnum(prop.Value, prop.Name, ["preserve", "addWith"]) },
                "tsqlSynProc" => opts with { TsqlSynProc = RequireEnum(prop.Value, prop.Name, ["preserve", "procedure", "proc"]) },
                "tsqlSynTran" => opts with { TsqlSynTran = RequireEnum(prop.Value, prop.Name, ["preserve", "transaction", "tran"]) },
                "tsqlSynExec" => opts with { TsqlSynExec = RequireEnum(prop.Value, prop.Name, ["preserve", "execute", "exec"]) },
                "forceBeginEnd" => opts with { ForceBeginEnd = RequireEnum(prop.Value, prop.Name, ["preserve", "on", "removeRedundant"]) },
                "tsqlOptionClauseLayout" => opts with { TsqlOptionClauseLayout = RequireEnum(prop.Value, prop.Name, ["preserve", "sameLine", "newLine"]) },
                "tsqlProcParamAlign" => opts with { TsqlProcParamAlign = RequireBool(prop.Value, prop.Name) },
                "goCase" => opts with { GoCase = RequireEnum(prop.Value, prop.Name, CaseModes3) },
                "nestedBlockComments" => opts with { NestedBlockComments = RequireEnum(prop.Value, prop.Name, ["preserve", "flatten"]) },
                "lintVarcharWithoutLength" => opts with { LintVarcharWithoutLength = RequireBool(prop.Value, prop.Name) },
                "lintUnicodePrefix" => opts with { LintUnicodePrefix = RequireBool(prop.Value, prop.Name) },

                // Section 10: BigQuery & Comments
                "bqBackticks" => opts with { BqBackticks = RequireEnum(prop.Value, prop.Name, ["preserve", "always", "perSegment", "strip"]) },
                "bqPipeLayout" => opts with { BqPipeLayout = RequireEnum(prop.Value, prop.Name, CanonicalLayouts) },
                "bqPipeBreakOverN" => opts with { BqPipeBreakOverN = RequireInt(prop.Value, prop.Name, 1, 10) },
                "bqPipeIndent" => opts with { BqPipeIndent = RequireBool(prop.Value, prop.Name) },
                "bqTrailingComma" => opts with { BqTrailingComma = RequireEnum(prop.Value, prop.Name, ["preserve", "add", "remove"]) },
                "bqHashComments" => opts with { BqHashComments = RequireEnum(prop.Value, prop.Name, ["preserve", "toDash", "toHash"]) },
                "bqStringQuotes" => opts with { BqStringQuotes = RequireEnum(prop.Value, prop.Name, ["preserve", "single", "double"]) },
                "bqTypeAliases" => opts with { BqTypeAliases = RequireEnum(prop.Value, prop.Name, ["preserve", "canonical"]) },
                "bqStructLayout" => opts with { BqStructLayout = RequireEnum(prop.Value, prop.Name, CanonicalLayouts) },
                "bqDdlOptionsLayout" => opts with { BqDdlOptionsLayout = RequireEnum(prop.Value, prop.Name, CanonicalLayouts) },
                "bqExceptLayout" => opts with { BqExceptLayout = RequireEnum(prop.Value, prop.Name, CanonicalLayouts) },
                "bqUnnestOffsetLayout" => opts with { BqUnnestOffsetLayout = RequireEnum(prop.Value, prop.Name, ["preserve", "sameLine", "newLine"]) },
                "normCommentSpace" => opts with { NormCommentSpace = ResolveBool(prop.Value, dialect, prop.Name) },
                "trailCommentGap" => opts with { TrailCommentGap = ResolveInt(prop.Value, dialect, prop.Name, 1, 8) },
                "commentWrapAtWidth" => opts with { CommentWrapAtWidth = ResolveBool(prop.Value, dialect, prop.Name) },
                "commentStyle" => opts with { CommentStyle = ResolveEnum(prop.Value, dialect, prop.Name, ["preserve", "line", "block"]) },

                _ => throw new RequestException("INVALID_PARAMS", $"Unknown formatting option '{prop.Name}'.")
                };
            }
        }

        // Forward-compat pinning: rules introduced after baseVersion default to preserve/no-op unless explicitly overridden.
        if (effectiveBaseVersion < SqlFormatResolvedOptions.CurrentSchemaVersion)
        {
            opts = ApplyVersionPinning(opts, overriddenKeys);
        }

        return opts;
    }

    private static SqlFormatResolvedOptions ApplyVersionPinning(SqlFormatResolvedOptions opts, HashSet<string> overridden) =>
        opts with
        {
            // Section 2
            MaxLineWidthMode = overridden.Contains("maxLineWidthMode") ? opts.MaxLineWidthMode : "off",
            IndentStyle = overridden.Contains("indentStyle") ? opts.IndentStyle : "preserve",
            ShortStatementInline = overridden.Contains("shortStatementInline") ? opts.ShortStatementInline : "preserve",
            PreserveSelectBlankLines = overridden.Contains("preserveSelectBlankLines") ? opts.PreserveSelectBlankLines : true,

            // Section 3
            KwCase = overridden.Contains("kwCase") ? opts.KwCase : "preserve",
            InsertedKwCase = overridden.Contains("insertedKwCase") ? opts.InsertedKwCase : "matchPrevailing",
            KwCaseOverrides = overridden.Contains("kwCaseOverrides") ? opts.KwCaseOverrides : new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase),
            TypeCase = overridden.Contains("typeCase") ? opts.TypeCase : "preserve",
            FnCase = overridden.Contains("fnCase") ? opts.FnCase : "preserve",
            FnLikeKwCase = overridden.Contains("fnLikeKwCase") ? opts.FnLikeKwCase : "preserve",
            LiteralCase = overridden.Contains("literalCase") ? opts.LiteralCase : "preserve",
            AsCase = overridden.Contains("asCase") ? opts.AsCase : "preserve",
            SysFnCase = overridden.Contains("sysFnCase") ? opts.SysFnCase : "preserve",
            VarCase = overridden.Contains("varCase") ? opts.VarCase : "preserve",
            HexLiteralCase = overridden.Contains("hexLiteralCase") ? opts.HexLiteralCase : "preserve",
            ExponentCase = overridden.Contains("exponentCase") ? opts.ExponentCase : "preserve",

            // Section 4
            ClauseAlign = overridden.Contains("clauseAlign") ? opts.ClauseAlign : "preserve",
            AlignAs = overridden.Contains("alignAs") && opts.AlignAs,
            AlignEquals = overridden.Contains("alignEquals") && opts.AlignEquals,
            AlignOnEquals = overridden.Contains("alignOnEquals") && opts.AlignOnEquals,
            AlignDdl = overridden.Contains("alignDdl") && opts.AlignDdl,
            AlignCaseThen = overridden.Contains("alignCaseThen") && opts.AlignCaseThen,
            AlignTrailComments = overridden.Contains("alignTrailComments") && opts.AlignTrailComments,

            // Section 5
            ColLayout = overridden.Contains("colLayout") ? opts.ColLayout : "preserve",
            CteColLayout = overridden.Contains("cteColLayout") ? opts.CteColLayout : "preserve",
            CommaPos = overridden.Contains("commaPos") ? opts.CommaPos : "preserve",
            ColAliasAs = overridden.Contains("colAliasAs") ? opts.ColAliasAs : "preserve",
            TableAliasAs = overridden.Contains("tableAliasAs") ? opts.TableAliasAs : "preserve",
            JoinInner = overridden.Contains("joinInner") ? opts.JoinInner : "preserve",
            JoinOuter = overridden.Contains("joinOuter") ? opts.JoinOuter : "preserve",
            NlBeforeOn = overridden.Contains("nlBeforeOn") ? opts.NlBeforeOn : "preserve",
            OnPredicateLayout = overridden.Contains("onPredicateLayout") ? opts.OnPredicateLayout : "preserve",
            ApplyLayout = overridden.Contains("applyLayout") ? opts.ApplyLayout : "preserve",
            SubqueryParenStyle = overridden.Contains("subqueryParenStyle") ? opts.SubqueryParenStyle : "preserve",

            // Section 6
            WhereAnchor = overridden.Contains("whereAnchor") ? opts.WhereAnchor : "preserve",
            HavingAnchor = overridden.Contains("havingAnchor") ? opts.HavingAnchor : "preserve",
            QualifyAnchor = overridden.Contains("qualifyAnchor") ? opts.QualifyAnchor : "preserve",
            BoolPos = overridden.Contains("boolPos") ? opts.BoolPos : "preserve",
            AndBreakPolicy = overridden.Contains("andBreakPolicy") ? opts.AndBreakPolicy : "preserve",
            OrBreakPolicy = overridden.Contains("orBreakPolicy") ? opts.OrBreakPolicy : "preserve",
            ParenOrLayout = overridden.Contains("parenOrLayout") ? opts.ParenOrLayout : "preserve",
            OpSpacing = overridden.Contains("opSpacing") ? opts.OpSpacing : "preserve",
            OpSpacingComparison = overridden.Contains("opSpacingComparison") ? opts.OpSpacingComparison : "inherit",
            OpSpacingArithmetic = overridden.Contains("opSpacingArithmetic") ? opts.OpSpacingArithmetic : "inherit",
            OpSpacingAssignment = overridden.Contains("opSpacingAssignment") ? opts.OpSpacingAssignment : "inherit",
            OpSpacingConcat = overridden.Contains("opSpacingConcat") ? opts.OpSpacingConcat : "inherit",
            CommaSpacing = overridden.Contains("commaSpacing") ? opts.CommaSpacing : "preserve",
            BetweenInline = overridden.Contains("betweenInline") ? opts.BetweenInline : "preserve",

            // Section 7
            QualifyColumns = overridden.Contains("qualifyColumns") ? opts.QualifyColumns : "preserve",
            QualifyExpandStarPrefix = overridden.Contains("qualifyExpandStarPrefix") && opts.QualifyExpandStarPrefix,
            AutoGenAliases = overridden.Contains("autoGenAliases") ? opts.AutoGenAliases : "preserve",
            QualifyDefaultSchema = overridden.Contains("qualifyDefaultSchema") ? opts.QualifyDefaultSchema : "preserve",
            IdentCase = overridden.Contains("identCase") ? opts.IdentCase : "preserve",
            InequalityOp = overridden.Contains("inequalityOp") ? opts.InequalityOp : "preserve",

            // Section 8
            InListLayout = overridden.Contains("inListLayout") ? opts.InListLayout : "preserve",
            WindowLayout = overridden.Contains("windowLayout") ? opts.WindowLayout : "preserve",
            GroupOrderLayout = overridden.Contains("groupOrderLayout") ? opts.GroupOrderLayout : "preserve",
            ExplicitAsc = overridden.Contains("explicitAsc") ? opts.ExplicitAsc : "preserve",
            InsertColLayout = overridden.Contains("insertColLayout") ? opts.InsertColLayout : "preserve",
            InsertValuesLayout = overridden.Contains("insertValuesLayout") ? opts.InsertValuesLayout : "preserve",
            UpdateSetLayout = overridden.Contains("updateSetLayout") ? opts.UpdateSetLayout : "preserve",
            DdlConstraintLayout = overridden.Contains("ddlConstraintLayout") ? opts.DdlConstraintLayout : "preserve",
            MergeLayout = overridden.Contains("mergeLayout") ? opts.MergeLayout : "preserve",
            Semicolons = overridden.Contains("semicolons") ? opts.Semicolons : "preserve",
            ParenSpace = overridden.Contains("parenSpace") ? opts.ParenSpace : "preserve",
            FnParenSpace = overridden.Contains("fnParenSpace") ? opts.FnParenSpace : "preserve",
            KwBeforeParenSpace = overridden.Contains("kwBeforeParenSpace") ? opts.KwBeforeParenSpace : "preserve",

            // Section 9
            SqlBrackets = overridden.Contains("sqlBrackets") ? opts.SqlBrackets : "preserve",
            ColAliasStyle = overridden.Contains("colAliasStyle") ? opts.ColAliasStyle : "preserve",
            TopParens = overridden.Contains("topParens") ? opts.TopParens : "preserve",
            NolockWith = overridden.Contains("nolockWith") ? opts.NolockWith : "preserve",
            TsqlSynProc = overridden.Contains("tsqlSynProc") ? opts.TsqlSynProc : "preserve",
            TsqlSynTran = overridden.Contains("tsqlSynTran") ? opts.TsqlSynTran : "preserve",
            TsqlSynExec = overridden.Contains("tsqlSynExec") ? opts.TsqlSynExec : "preserve",
            ForceBeginEnd = overridden.Contains("forceBeginEnd") ? opts.ForceBeginEnd : "preserve",
            TsqlOptionClauseLayout = overridden.Contains("tsqlOptionClauseLayout") ? opts.TsqlOptionClauseLayout : "preserve",
            TsqlProcParamAlign = overridden.Contains("tsqlProcParamAlign") && opts.TsqlProcParamAlign,
            GoCase = overridden.Contains("goCase") ? opts.GoCase : "preserve",
            NestedBlockComments = overridden.Contains("nestedBlockComments") ? opts.NestedBlockComments : "preserve",
            LintVarcharWithoutLength = overridden.Contains("lintVarcharWithoutLength") && opts.LintVarcharWithoutLength,
            LintUnicodePrefix = overridden.Contains("lintUnicodePrefix") && opts.LintUnicodePrefix,

            // Section 10
            BqBackticks = overridden.Contains("bqBackticks") ? opts.BqBackticks : "preserve",
            BqPipeLayout = overridden.Contains("bqPipeLayout") ? opts.BqPipeLayout : "preserve",
            BqPipeIndent = overridden.Contains("bqPipeIndent") && opts.BqPipeIndent,
            BqTrailingComma = overridden.Contains("bqTrailingComma") ? opts.BqTrailingComma : "preserve",
            BqHashComments = overridden.Contains("bqHashComments") ? opts.BqHashComments : "preserve",
            BqStringQuotes = overridden.Contains("bqStringQuotes") ? opts.BqStringQuotes : "preserve",
            BqTypeAliases = overridden.Contains("bqTypeAliases") ? opts.BqTypeAliases : "preserve",
            BqStructLayout = overridden.Contains("bqStructLayout") ? opts.BqStructLayout : "preserve",
            BqDdlOptionsLayout = overridden.Contains("bqDdlOptionsLayout") ? opts.BqDdlOptionsLayout : "preserve",
            BqExceptLayout = overridden.Contains("bqExceptLayout") ? opts.BqExceptLayout : "preserve",
            BqUnnestOffsetLayout = overridden.Contains("bqUnnestOffsetLayout") ? opts.BqUnnestOffsetLayout : "preserve",
            NormCommentSpace = overridden.Contains("normCommentSpace") && opts.NormCommentSpace,
            CommentWrapAtWidth = overridden.Contains("commentWrapAtWidth") && opts.CommentWrapAtWidth,
            CommentStyle = overridden.Contains("commentStyle") ? opts.CommentStyle : "preserve"
        };

    /// <summary>Computes honestly reported inactive rules (e.g. Layout rules when Layout is OFF, metadata rules without metadata, unsupported dialect values).</summary>
    public static List<FormatSqlInactiveRule> ComputeInactiveRules(
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        bool hasDialectAstFormatter,
        bool hasMetadata,
        bool isCaseSensitiveOrBinary = false,
        bool hasDefaultSchema = true)
    {
        var inactive = new List<FormatSqlInactiveRule>();
        var layoutInactive = !classes.Layout || !hasDialectAstFormatter;

        if (layoutInactive)
        {
            void AddLayout(string name, bool active)
            {
                if (active) inactive.Add(new FormatSqlInactiveRule(name, "requiresLayout"));
            }

            // Section 2
            AddLayout("maxLineWidthMode", options.MaxLineWidthMode != "off");
            AddLayout("maxLineWidth", options.MaxLineWidthMode == "fixed");
            AddLayout("indentStyle", options.IndentStyle != "preserve");
            AddLayout("indentSize", options.IndentStyle != "preserve");
            AddLayout("tabWidth", options.IndentStyle == "tabs");
            AddLayout("continuationIndentMode", options.ContinuationIndentMode == "custom");
            AddLayout("indentBlocks", options.IndentBlocks);
            AddLayout("indentCase", options.IndentCase);
            AddLayout("indentDdlCols", options.IndentDdlCols);
            AddLayout("indentProcParams", options.IndentProcParams);
            AddLayout("shortStatementInline", options.ShortStatementInline != "preserve");
            AddLayout("blankBetweenStatements", options.BlankBetweenStatements > 0);
            AddLayout("maxBlankLines", options.MaxBlankLines >= 0);
            AddLayout("blankBetweenCtes", options.BlankBetweenCtes > 0);
            if (options.Dialect == SqlFormatDialect.Tsql)
            {
                AddLayout("blankBeforeGo", options.BlankBeforeGo > 0);
                AddLayout("blankAfterGo", options.BlankAfterGo > 0);
            }

            // Section 4
            AddLayout("clauseAlign", options.ClauseAlign != "preserve");
            AddLayout("alignAs", options.AlignAs);
            AddLayout("alignEquals", options.AlignEquals);
            AddLayout("alignOnEquals", options.AlignOnEquals);
            AddLayout("alignDdl", options.AlignDdl);
            AddLayout("alignCaseThen", options.AlignCaseThen);
            AddLayout("alignTrailComments", options.AlignTrailComments);

            // Section 5
            AddLayout("colLayout", options.ColLayout != "preserve");
            AddLayout("cteColLayout", options.CteColLayout != "preserve");
            AddLayout("commaPos", options.CommaPos != "preserve");
            AddLayout("nlAfterSelect", options.NlAfterSelect);
            AddLayout("indentJoin", options.IndentJoin);
            AddLayout("nlBeforeOn", options.NlBeforeOn != "preserve");
            AddLayout("shortOnInline", options.ShortOnInline);
            AddLayout("onPredicateLayout", options.OnPredicateLayout != "preserve");
            if (options.Dialect == SqlFormatDialect.Tsql)
                AddLayout("applyLayout", options.ApplyLayout != "preserve");
            AddLayout("setOpBlankLines", options.SetOpBlankLines > 0);
            AddLayout("distinctTopPlacement", options.DistinctTopPlacement == "breakAfter");
            AddLayout("subqueryParenStyle", options.SubqueryParenStyle != "preserve");

            // Section 6
            AddLayout("anchorSpacing", options.WhereAnchor is "1=1" or "TRUE");
            AddLayout("boolPos", options.BoolPos != "preserve");
            AddLayout("andBreakPolicy", options.AndBreakPolicy != "preserve");
            AddLayout("orBreakPolicy", options.OrBreakPolicy != "preserve");
            AddLayout("parenOrLayout", options.ParenOrLayout != "preserve");
            AddLayout("indentBool", options.IndentBool);
            AddLayout("shortWhereInline", options.ShortWhereInline);
            AddLayout("opSpacing", options.OpSpacing != "preserve");
            AddLayout("opSpacingComparison", options.OpSpacingComparison != "inherit");
            AddLayout("opSpacingArithmetic", options.OpSpacingArithmetic != "inherit");
            AddLayout("opSpacingAssignment", options.OpSpacingAssignment != "inherit");
            AddLayout("opSpacingConcat", options.OpSpacingConcat != "inherit");
            AddLayout("commaSpacing", options.CommaSpacing != "preserve");
            AddLayout("betweenInline", options.BetweenInline != "preserve");

            // Section 8
            AddLayout("inListLayout", options.InListLayout != "preserve");
            AddLayout("windowLayout", options.WindowLayout != "preserve");
            AddLayout("groupOrderLayout", options.GroupOrderLayout != "preserve");
            AddLayout("inlineShortCase", options.InlineShortCase);
            AddLayout("cteAsPlacement", options.CteAsPlacement == "newLine");
            AddLayout("insertColLayout", options.InsertColLayout != "preserve");
            AddLayout("insertValuesLayout", options.InsertValuesLayout != "preserve");
            AddLayout("updateSetLayout", options.UpdateSetLayout != "preserve");
            AddLayout("ddlOpenParen", options.DdlOpenParen == "newLine");
            AddLayout("ddlConstraintLayout", options.DdlConstraintLayout != "preserve");
            AddLayout("mergeLayout", options.MergeLayout != "preserve");
            AddLayout("parenSpace", options.ParenSpace != "preserve");
            AddLayout("fnParenSpace", options.FnParenSpace != "preserve");
            AddLayout("kwBeforeParenSpace", options.KwBeforeParenSpace != "preserve");

            // Section 9 & 10
            if (options.Dialect == SqlFormatDialect.Tsql)
            {
                AddLayout("tsqlOptionClauseLayout", options.TsqlOptionClauseLayout != "preserve");
                AddLayout("tsqlProcParamAlign", options.TsqlProcParamAlign);
            }
            if (options.Dialect == SqlFormatDialect.BigQuery)
            {
                AddLayout("bqPipeLayout", options.BqPipeLayout != "preserve");
                AddLayout("bqPipeIndent", options.BqPipeIndent);
                AddLayout("bqStructLayout", options.BqStructLayout != "preserve");
                AddLayout("bqDdlOptionsLayout", options.BqDdlOptionsLayout != "preserve");
                AddLayout("bqExceptLayout", options.BqExceptLayout != "preserve");
                AddLayout("bqUnnestOffsetLayout", options.BqUnnestOffsetLayout != "preserve");
            }
            AddLayout("trailCommentGap", options.TrailCommentGap != 2);
            AddLayout("commentWrapAtWidth", options.CommentWrapAtWidth);

            // Structural Normalize / Rewrite rules that require the AST layout pass (skipped by Layout-OFF in-place mode).
            // Both TsqlFormatter and BigQueryFormatter support `colAliasAs` and `tableAliasAs` in-place under Layout-OFF.
            if (classes.Normalize)
            {
                if (!hasDialectAstFormatter)
                {
                    AddLayout("colAliasAs", options.ColAliasAs != "preserve" && !(options.Dialect == SqlFormatDialect.Tsql && options.ColAliasStyle == "equalsLeft"));
                    AddLayout("tableAliasAs", options.TableAliasAs != "preserve");
                }
                AddLayout("joinInner", options.JoinInner != "preserve");
                AddLayout("joinOuter", options.JoinOuter != "preserve");
                AddLayout("explicitAsc", options.ExplicitAsc != "preserve");
                var semicolonsUnsupported = (options.Dialect == SqlFormatDialect.Tsql && options.Semicolons == "finalOptional")
                    || (options.Dialect == SqlFormatDialect.BigQuery && options.Semicolons == "onlyWhereRequired");
                AddLayout("semicolons", options.Semicolons != "preserve" && !semicolonsUnsupported);
                if (options.Dialect == SqlFormatDialect.BigQuery)
                    AddLayout("bqTrailingComma", options.BqTrailingComma != "preserve");
            }
            if (classes.Rewrite)
            {
                var whereUnsupported = options.Dialect == SqlFormatDialect.Tsql && options.WhereAnchor == "TRUE";
                var havingUnsupported = options.Dialect == SqlFormatDialect.Tsql && options.HavingAnchor == "TRUE";
                AddLayout("whereAnchor", options.WhereAnchor != "preserve" && !whereUnsupported);
                AddLayout("havingAnchor", options.HavingAnchor != "preserve" && !havingUnsupported);
                if (options.Dialect == SqlFormatDialect.BigQuery)
                    AddLayout("qualifyAnchor", options.QualifyAnchor != "preserve");
                if (hasMetadata)
                {
                    AddLayout("autoGenAliases", options.AutoGenAliases != "preserve");
                    if (hasDefaultSchema)
                        AddLayout("qualifyDefaultSchema", options.QualifyDefaultSchema != "preserve");
                }
            }
        }

        if (classes.Rewrite && !hasMetadata)
        {
            if (options.QualifyColumns != "preserve") inactive.Add(new FormatSqlInactiveRule("qualifyColumns", "requiresMetadata"));
            if (options.AutoGenAliases != "preserve") inactive.Add(new FormatSqlInactiveRule("autoGenAliases", "requiresMetadata"));
            if (options.QualifyDefaultSchema != "preserve") inactive.Add(new FormatSqlInactiveRule("qualifyDefaultSchema", "requiresMetadata"));
            if (options.IdentCase != "preserve") inactive.Add(new FormatSqlInactiveRule("identCase", "requiresMetadata"));
        }
        else if (classes.Rewrite && hasMetadata)
        {
            if (!hasDefaultSchema && options.QualifyDefaultSchema != "preserve")
                inactive.Add(new FormatSqlInactiveRule("qualifyDefaultSchema", "requiresMetadata"));
            if (isCaseSensitiveOrBinary && options.IdentCase != "preserve")
                inactive.Add(new FormatSqlInactiveRule("identCase", "disabledByDependency"));
        }

        if (options.Dialect == SqlFormatDialect.Tsql && classes.Normalize && options.ColAliasStyle == "equalsLeft" && options.ColAliasAs != "preserve")
        {
            inactive.Add(new FormatSqlInactiveRule("colAliasAs", "disabledByDependency"));
        }

        if (options.Dialect == SqlFormatDialect.Tsql && options.WhereAnchor == "TRUE" && classes.Rewrite)
        {
            inactive.Add(new FormatSqlInactiveRule("whereAnchor", "unsupportedDialect"));
        }
        if (options.Dialect == SqlFormatDialect.Tsql && options.HavingAnchor == "TRUE" && classes.Rewrite)
        {
            inactive.Add(new FormatSqlInactiveRule("havingAnchor", "unsupportedDialect"));
        }
        if (options.Dialect == SqlFormatDialect.Tsql && options.Semicolons == "finalOptional" && classes.Normalize)
        {
            inactive.Add(new FormatSqlInactiveRule("semicolons", "unsupportedDialect"));
        }
        if (options.Dialect == SqlFormatDialect.BigQuery && options.Semicolons == "onlyWhereRequired" && classes.Normalize)
        {
            inactive.Add(new FormatSqlInactiveRule("semicolons", "unsupportedDialect"));
        }

        return inactive;
    }

    private static JsonElement UnwrapSplit(JsonElement value, SqlFormatDialect dialect, string name)
    {
        if (value.ValueKind != JsonValueKind.Object) return value;
        if (!value.TryGetProperty("tsql", out var tsql) || !value.TryGetProperty("bq", out var bq))
            throw new RequestException("INVALID_PARAMS", $"Split option '{name}' must contain both 'tsql' and 'bq' keys.");
        var count = 0;
        foreach (var _ in value.EnumerateObject()) count++;
        if (count != 2)
            throw new RequestException("INVALID_PARAMS", $"Split option '{name}' must contain only 'tsql' and 'bq' keys.");
        return dialect == SqlFormatDialect.BigQuery ? bq : tsql;
    }

    private static string ResolveEnum(JsonElement value, SqlFormatDialect dialect, string name, string[] allowed) =>
        RequireEnum(UnwrapSplit(value, dialect, name), name, allowed);

    private static int ResolveInt(JsonElement value, SqlFormatDialect dialect, string name, int min, int max) =>
        RequireInt(UnwrapSplit(value, dialect, name), name, min, max);

    private static bool ResolveBool(JsonElement value, SqlFormatDialect dialect, string name) =>
        RequireBool(UnwrapSplit(value, dialect, name), name);

    private static string RequireEnum(JsonElement value, string name, string[] allowed)
    {
        if (value.ValueKind != JsonValueKind.String)
            throw new RequestException("INVALID_PARAMS", $"Option '{name}' must be a string.");
        var s = value.GetString()!;
        if (Array.IndexOf(allowed, s) < 0)
            throw new RequestException("INVALID_PARAMS", $"Invalid value for option '{name}'.");
        return s;
    }

    private static int RequireInt(JsonElement value, string name, int min, int max)
    {
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out var n) || n < min || n > max)
            throw new RequestException("INVALID_PARAMS", $"Option '{name}' must be an integer between {min} and {max}.");
        return n;
    }

    private static bool RequireBool(JsonElement value, string name)
    {
        if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new RequestException("INVALID_PARAMS", $"Option '{name}' must be a boolean.");
        return value.GetBoolean();
    }

    private static Dictionary<string, string> ParseKwCaseOverrides(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Object)
            throw new RequestException("INVALID_PARAMS", "kwCaseOverrides must be an object.");
        var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var prop in value.EnumerateObject())
        {
            if (dict.Count >= 64)
                throw new RequestException("INVALID_PARAMS", "kwCaseOverrides exceeds maximum of 64 entries.");
            if (prop.Name.Length is < 1 or > 32 || !prop.Name.All(c => char.IsAsciiLetter(c) || c == '_'))
                throw new RequestException("INVALID_PARAMS", $"Invalid keyword override key '{prop.Name}'.");
            dict[prop.Name] = RequireEnum(prop.Value, $"kwCaseOverrides.{prop.Name}", CaseModes4);
        }
        return dict;
    }

    private static CommaPosContextsOptions ParseCommaContexts(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Object)
            throw new RequestException("INVALID_PARAMS", "commaPosContexts must be an object.");
        var ctx = new CommaPosContextsOptions();
        foreach (var prop in value.EnumerateObject())
        {
            var mode = RequireEnum(prop.Value, $"commaPosContexts.{prop.Name}", CommaContextOverrides);
            ctx = prop.Name switch
            {
                "select" => ctx with { Select = mode },
                "inList" => ctx with { InList = mode },
                "ddl" => ctx with { Ddl = mode },
                "fnArgs" => ctx with { FnArgs = mode },
                "values" => ctx with { Values = mode },
                "set" => ctx with { Set = mode },
                "procParams" => ctx with { ProcParams = mode },
                "struct" => ctx with { Struct = mode },
                "options" => ctx with { Options = mode },
                "except" => ctx with { Except = mode },
                _ => throw new RequestException("INVALID_PARAMS", $"Unknown commaPosContexts key '{prop.Name}'.")
            };
        }
        return ctx;
    }

    private static IdentCaseTargetsOptions ParseIdentCaseTargets(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Object)
            throw new RequestException("INVALID_PARAMS", "identCaseTargets must be an object.");
        var targets = new IdentCaseTargetsOptions();
        foreach (var prop in value.EnumerateObject())
        {
            var b = RequireBool(prop.Value, $"identCaseTargets.{prop.Name}");
            targets = prop.Name switch
            {
                "tables" => targets with { Tables = b },
                "columns" => targets with { Columns = b },
                "schemas" => targets with { Schemas = b },
                _ => throw new RequestException("INVALID_PARAMS", $"Unknown identCaseTargets key '{prop.Name}'.")
            };
        }
        return targets;
    }
}
