# Web APIs and nested data

Part of the [platform proposal](platform-proposal.md). Status: my proposal, for stage 3. Nothing is built.

| Step | What it does |
| --- | --- |
| **Call web API** | One request. Gives the status, the headers, and the body as text, a file or your own type |
| **Read web API** | A source in a Data Flow. Reads all pages as rows |
| **Flatten** | Turns JSON or XML text in a column into rows |

The [file source](platform-files.md#text-files) reads JSON and XML with the same settings.

```kdl
step read tool=http.read id=s4t9w {
  connection shop-api
  get "/v2/orders"
  param "updated_after" from=last.ReadTo
  paging next-link at="links.next"
  format json {
    rows orders at="data[*]" {
      column Id at="id" type=bigint
      column Customer at="customer.name" type="nvarchar(100)"
    }
    rows lines at="data[*].lines[*]" {
      parent OrderId from=orders.Id
      position LineNo
      column Sku at="sku" type="nvarchar(20)"
    }
  }
}
```

It has two outputs, `read.orders` and `read.lines`. Send them to two tables, marked [commit
together](platform-proposal.md#the-canvas), with orders first.

## Paging

| Kind | The next request | The end |
| --- | --- | --- |
| **Next link** | An address in the answer | No link |
| **Link header** | The address marked `rel="next"` | No such link |
| **Cursor** | A value from the answer, put in the address, a header or the body | No value |
| **Page number** | One higher | An empty page |
| **Offset** | Moves on by the rows that *came*, not the rows you asked for | An empty page |

You can also name a field that says *no more*, or write the next request in C#.

- **A short page is not the end,** because a service may send fewer rows than you ask for. In a test, moving on by 50
  when 30 came silently lost 80 of 220 rows.
- **An empty page does not end a next link.** Microsoft Graph [can send
  one](https://learn.microsoft.com/en-us/graph/paging).
- **Rows can move while you read.** With page numbers and offsets, one deleted row makes you miss another, and one new row
  can give you another twice, which [stops a merge](platform-rows.md#how-a-destination-writes). Against rows that come
  twice, ask for an order that new rows do not change, or put a Distinct before the load. Neither helps against missed
  rows, so use a cursor or a next link if the service has one.

**Endless loops.** Data Factory [calls for
ever](https://learn.microsoft.com/en-us/azure/data-factory/connector-rest#pagination-support) if the last page links to
itself, and [people hit
this](https://learn.microsoft.com/en-us/answers/questions/906717/pagination-in-adf-using-rest-api-giving-duplicate).
Rune stops with an error if it would send the same request twice, if a page repeats the rows of the one before, or after
10,000 pages. You can change each, for example to *a repeated page is the end*.

## Sign-in

The connection holds the address, the kind of sign-in and the [secret](platform-secrets.md): none, basic, bearer token,
a key in a header or the address, or OAuth client credentials, where Rune fetches and renews the token. Signing in
through a browser belongs in the core and comes later.

**The secret goes only to the connection's own address,** which means `https`, host and port together. With OAuth, the
address that hands out tokens is locked to the secret in the same way. A next link or redirect to another address, plain
`http` included, stops the step, unless you list it. .NET itself passes on a key in a custom header (tested).

## Limits and failures

Set *calls at once* and *calls per minute* on the connection. Both count across all executions, like other [shared
limits](platform-events.md#one-at-a-time). If the service tells one execution to slow down, all of them wait.

| What happens | Reading | Sending, such as POST |
| --- | --- | --- |
| 429, *too many requests* | Waits as long as [`Retry-After`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Retry-After) says, then repeats | Same |
| No connection could be made | Tries again | Tries again, because nothing was sent |
| 408, any 5xx, a time limit, a broken answer | Tries again | **Unknown** |
| Any other 4xx, or your `fail-when` finds an error in the body | Fails | Fails |

- **One request is sent up to 5 times,** with waits of 1, 2, 4 and 8 seconds. This is not the setting
  [*Retries*](platform-operating.md#three-more-ways-to-recover), which runs the whole Data Flow or step again and is 0
  until you change it.
- **A 429 does not count as one of the 5.** Without a `Retry-After`, which a service may leave out, Rune waits 1 second,
  then twice as long each time.
- **If the waits after a 429 add up to more than 15 minutes for one request,** the step fails and says when to come back.
  If a service has its own signal, like [GitHub's
  403](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), you name it.
- **Reading** means GET, all of Read web API, and a POST that you mark *only reads*.
- **.NET repeats some calls by itself.** If a reused connection closes without an answer, `HttpClient` sends a call that
  has no body again, POST and DELETE too, and reports only the second answer (tested). So Rune always gives such a call an
  empty body, which stops this for POST (tested), and the test kit checks it for each method.
- **Unknown** means that the service may have done it, and [your setting](platform-recovery.md#did-it-arrive) decides.
  PUT and DELETE are [repeatable by definition](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2), so there the
  form suggests *Run it again*.
- **An idempotency key** lets the service recognise a repeat. Rune sends its *write id*. Services forget keys, [Stripe
  after 24 hours or more](https://docs.stripe.com/api/idempotent_requests), so you enter how long one lasts. Some
  services also repeat a saved error: Stripe's API v1 gives the same 500 again for the same key. A person is asked when the
  key's time is over, when the body would differ, or when the fifth time brings no answer either.
- **Time limits:** 15 seconds to connect, 100 until the answer begins, and 60 without a new byte.

**If page 437 of 500 fails,** Rune sends the request for that page again, up to 5 times in all. Up to 16 MB, a page is
held until it is complete, so a broken one never sends half its rows on. A larger one streams, and a break fails the Data
Flow. If the fifth fails too, nothing is loaded and **a retry starts at page 1**, because a cursor may have expired. For a
long read, put a [For each](platform-containers.md#loops-for-big-and-wide-work) over days around it. Then only the failed
days repeat.

## Sending rows

A destination for web APIs comes later. Until then, use a loop:

```kdl
for-each batch in="customers.Chunk(100)" key="batch[0].Id" id=l5c8r {
  step send tool=http.call id=s3w6y {
    connection crm
    post "/v1/customers/batch"
    body from=batch as=json
    idempotency-key header="Idempotency-Key" lasts="24h"
    if-unknown run-again
  }
} // batch
```

A retry sends only the missing batches. The list must fit in memory.

## From nested to rows

- **Each list you pick becomes an output.** Two lists in one record are never multiplied. Data Factory's copy step [takes
  only
  one](https://learn.microsoft.com/en-us/azure/data-factory/copy-activity-schema-and-type-mapping#hierarchical-source-to-tabular-sink).
- **`parent` copies a column from any level above.** `position` numbers the items, for lists without a key.
- **A column never holds a list.** Pick it as rows, or keep it as JSON text with `as=json`.
- **A single object** where a list was expected counts as a list of one. Long numbers keep every digit.
- **XML:** `@id` is an attribute, `text()` the text, and `s:Order/s:Line` a path. Rune compares the namespace, not the
  prefix, and allows several. SSIS [takes
  one](https://learn.microsoft.com/en-us/sql/integration-services/data-flow/xml-source).

**Memory.** One outermost record is held at a time, up to 16 MB. If one order has a million lines, pick `lines` alone.
You can still copy values that stand *before* the list, but not after it.

**When the shape changes.** JSON has no column list to read first, so [schemas](platform-rows.md#schemas) differ here:

| | Unknown field | Missing field |
| --- | --- | --- |
| **Strict** | Stops when Rune meets it | Stops |
| **Lax** | Named in the history. **Keep the rest** saves all such fields in one JSON column | Empty if the column allows it, otherwise a bad row |
| **Programmatic** | Your C# sees the first records and decides the paths and columns | Your code decides |

**Bad records.** One value that does not fit makes the whole record a [bad row](platform-events.md#bad-rows), so no line
loses its order. The error port gives page, path, reason and text. Broken JSON or XML fails the call or file. In JSON
lines, only that line is bad.

## The panel

**Send one request** shows the answer beside the rows. It becomes a sample file only when you press **Save**, with a
warning that it may hold personal data. Click a field or list to add it. A path that finds nothing is marked. Types are
only guessed, so check lengths. The steps need *Describe*, *Sample*, *Check*, *Show* and *Button* from [the public
methods](platform-extensions.md#forms-and-looks), and one new control for the public list: a tree to pick fields from.

**Left out for now:** client certificates, signed requests, SOAP, OpenAPI and XSD files, and filters inside paths.

## What I tested

On one Windows PC, with a made-up local service:

- 160 MB of JSON, a million orders with lines and discounts, became three sets of rows with the right keys. Live memory
  grew by less than 0.2 MB. 101 MB of XML did the same.
- All five kinds of paging gave every row. Page numbers still did when the service asked for a wait or cut a
  page off halfway. Every endless loop was stopped.

Not tested: real services, OAuth, shared limits, idempotency keys, the panel, and a record near the 16 MB limit. The
prototype reads a record again from its start each time more of it arrives, which took three minutes for 1 MB in tiny
pieces. The real reader must not do that.
