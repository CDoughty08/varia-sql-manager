# Configuration files

Part of the [platform proposal](platform-proposal.md). Status: my proposal. Nothing is built. [Parts were
tried](#what-was-tested).

| You want to | Step |
| --- | --- |
| Write a whole file, such as `nginx.conf` | **Fill a template** |
| Change a few values in a file, such as `appsettings.json` or `Web.config` | **Change settings** |

Both use each [target's values](platform-targets.md), show the difference first, and can lead to [restart if
changed](platform-automation.md#safety-when-things-break).

## Fill a template

A template is the real file with C# in it:

```text
upstream shop {
  {% foreach (var node in web.all) { %}
    server {{ node.address }}:{{ node.port }} weight={{ node.weight ?? 1 }};
  {% } %}
}
```

`{{ }}` writes a value. `{% %}` holds a C# statement on its own line, and leaves no blank line. The marks are
Ansible's, but inside is only C#, with the names and IntelliSense of any expression. If your file needs `{{` itself,
choose others.

**A missing value is an error, never empty text.** A wrong name shows while you type. Without the `?? 1` above, a node
that has no weight shows this in the preview:

```text
nginx.conf.tmpl line 3: node.weight has no value
```

| Other choice | Why not |
| --- | --- |
| [Scriban](https://scriban.github.io/docs/runtime/safe-runtime/), [Liquid](https://github.com/sebastienros/fluid) | One more language. Missing values are empty unless you turn on strict mode |
| [Razor](https://learn.microsoft.com/en-us/aspnet/core/mvc/views/razor) | C#, but made for HTML, and it encodes values as HTML |
| Only `{{Name}}` | No loops |

### A value cannot break the file

Rune knows the format from the file's name, or you choose it:

| Format | The password `a"b'<c` becomes |
| --- | --- |
| JSON, YAML | `"a\"b'<c"`, or without the outer quotes if you wrote those yourself |
| XML | `a&quot;b&apos;&lt;c` |
| Shell | `'a"b'\''<c'` |
| Others, such as nginx and ini | Unchanged. A line break is an error, but a `;` is not, so check these with their own program |

Numbers stay numbers, and the text `no` stays text in YAML. For this, Rune must know where quotes really begin: not in a
comment, and not inside a word such as `it's`. In a comment, a value is written as it is, and one that would end the
comment is an error. So is any value inside a shell here-document. A date needs a format from you.

## Change settings

```kdl
step settings tool=host.settings id=s7p2c {
  connection from=site.shell
  path value=#"$"C:/sites/shop/{app.Version}/appsettings.json""#
  set "ConnectionStrings:Shop" from=site.shopDb
  set "Kestrel:Port" from=site.port
  set "Logging:LogLevel:Default" "Warning"
}
```

**Only the named values change.** Comments, order, spacing, line endings and encoding stay as they were.

| File | How you name a value |
| --- | --- |
| JSON, with or without comments | `Kestrel:Port`, as in .NET. `Hosts:0` is the first item, `Hosts` the whole list |
| `Web.config` | `appSettings:Mode`, `connectionStrings:Shop` |
| Any XML | An XPath, such as `/configuration/system.web/compilation/@debug` |
| ini, `.env` | `Db:Port`, or `PORT` |

YAML and `.properties` come later. Until then, use a template.

- **A name that is not there is an error:** *Kestrel:port is not in the file. Did you mean Kestrel:Port?* With
  `if-missing=add` at the end of that `set` line, it is created, in JSON, `appSettings` and `connectionStrings`. A JSON
  name that differs only in upper and lower case stays an error, because .NET refuses a file that has both.
- **A name that fits two places** is an error, and so is text where the file has a number.
- **Encrypted `Web.config` sections** are refused. Only [ASP.NET's own
  tool](https://learn.microsoft.com/en-us/previous-versions/aspnet/dtkwfdky(v=vs.100)) can write those.
- **`.env` has no single standard,** so a value that programs would read differently, such as one with `$`, is refused.
  With a template you decide how it is written.

**The catch:** a setting that you delete from the step keeps its last value in the file. So unpack each version into [a
folder of its own](platform-host-steps.md#a-folder-for-each-version). Edits then begin with the file that shipped.
List that file as [changed later](platform-host-steps.md#files-and-archives) on the Unpack step, or the next run stops
there. Name this step at the restart too, as in `restart-if-changed switch settings`.

| Tool | Difference |
| --- | --- |
| [Octopus](https://octopus.com/docs/projects/steps/configuration-features/structured-configuration-variables-feature) | Also does YAML and `.properties`. In [its source](https://github.com/OctopusDeploy/Calamari/blob/main/source/Calamari.Common/Features/StructuredVariables/JsonUpdateMap.cs), names that match nothing are skipped. The library calls it uses lost all comments in our JSON sample |
| [Azure DevOps](https://learn.microsoft.com/en-us/azure/devops/pipelines/tasks/reference/file-transform-v2) | XML and JSON. Adds no new JSON names |
| [`Web.Release.config`](https://learn.microsoft.com/en-us/previous-versions/aspnet/dd465326(v=vs.110)) | Can also insert and remove elements. You can keep using it in your build |
| [Ansible `lineinfile`](https://docs.ansible.com/ansible/latest/collections/ansible/builtin/lineinfile_module.html) | Finds a line by pattern, and adds a line if none matches |

## Secrets in a file

Best is no password at all, as with a [managed identity](platform-secrets.md#cloud-sign-in-without-a-password), then a
vault that the application asks itself. Environment variables win over `appsettings.json` in [ASP.NET
Core](https://learn.microsoft.com/en-us/aspnet/core/fundamentals/configuration/), but are [plain text
too](https://learn.microsoft.com/en-us/aspnet/core/security/app-secrets).

If it must be in the file, `Secret.Text($"Server={site.db};Password={site.password}")` makes a text that is itself
secret. Ordinary text made from a secret is an error. Preview, log and history show this:

```text
 web-02   C:/sites/shop/appsettings.json
   Kestrel:Port              5000 -> 8443
   ConnectionStrings:Shop    secret changed
```

## Writing it on the host

```kdl
step sshd tool=host.template id=s2k6v {
  connection from=host.shell
  elevate #true
  template file="./sshd_config.tmpl"
  path "/etc/ssh/sshd_config"
  owner "root"
  group "root"
  mode "0600"
  check-before "/usr/sbin/sshd" "-t" "-f"
}
```

The worker fills in the text. If content, owner and rights already match, nothing is written. Otherwise the new file is
written beside the old one, under a hidden name, with its final rights set before any content. **check-before** runs your
command, with the path of the new file added at the end. Then a rename puts it in place, so no program reads half a file.
On Windows, the call that keeps the old file's rights can [lose the old
file](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew) if it fails half way, unless it
is given a backup name. So Rune gives one, and deletes that copy afterwards.

- **`nginx -t` checks a whole configuration,** not one site's file. Use `check-after "nginx" "-t"`, which runs after the
  rename and before your restart. Until it passes, the old file stays beside the new one under a hidden name. If the check
  fails, Rune puts the old file back. If the worker dies in between, the step is not done, although the content
  matches. The next try runs the check first, and puts the old file back if it fails. Until then both are listed as owed.
- **`keep-old #true`** keeps one copy of the previous file. It is off, because old copies hold old passwords.
- **Owner and rights** stay as they were if you leave them out. A new file on Linux must state them.
- **A link** stays a link, and the file behind it changes. With elevation, a link that an ordinary account could have
  made is an error, as in the [File step](platform-host-steps.md#the-first-version).
- **Line endings, byte order mark and last newline** are the template's. Set `line-ending lf` if Git may change them.
- **If the rename is refused,** the step fails and the old file stays. This happens when a Windows program holds the
  file open, or when Docker mounts that single file.

In the [panel](platform-extensions.md#forms-and-looks), *Choices* lists setting names from a sample file, *Check*
compiles the template, and *Show* gives the finished file for one target. The code box needs one new language, text with C#
in it. Like every control, it becomes public in the same release.

## What was tested

- **On Windows, in C#:** JSON and XML edits changed only the wanted bytes, with CRLF, LF and a byte order mark. 20,000
  random JSON files read back right. Difficult values survived JSON, XML, YAML and Bash templates, but an apostrophe in a
  comment made the prototype leave out the quotes, so that must be fixed first.
- **On Ubuntu:** 200 swaps never showed a reader half a file, and `visudo` refused a bad file before the swap.
- **Not tested:** real hosts over SSH, IIS, nginx, sshd, IntelliSense in a template, and SELinux labels or extra Linux
  access lists, which a rename may lose.
