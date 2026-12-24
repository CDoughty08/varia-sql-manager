// Walks that cross areas: one real task from start to end.
'use strict'

flow('all/night-failure', { title: 'A load fails at night, and does not fail like that again', who: 'Priya at night, Kari in the morning', text: 'Nightly orders stops at 02:19 because the warehouse is full. From the mail to the finished load, and then to a check that stops it sooner next time.', steps: [
  { go: 'jobs/alerts?as=priya&row=fail&mail=1', do: 'At 02:19 this mail reached Priya, who is on call and pressed <b>Seen it</b> at 02:31. At 08:36 Jonas wrote that there is more room now.' },
  { go: 'runs/tonight?row=orders', do: '08:42. Kari starts the day here. Each line says what happens if nobody acts, and by when.' },
  { go: 'servers/logs?q=1105', do: 'Is this the first time? No. The same error stands in the logs on 19 December, in another job. The bars show the days.', hit: 'days' },
  { go: 'runs/execution', do: 'The execution opens at the step that failed. Before a retry, press <b>Look at the space on DWH01</b>.', hit: 'space' },
  { go: 'insight/failed-query?q=space', do: 'The query for this error is written already. It has not run. Press <b>Execute</b>.', hit: 'run' },
  { go: 'insight/failed-query?q=space&ran=1', do: '20 GB can still be added, and the retry needs about 90 MB. Press <b>Retry 1234 on rune-prod...</b>.', hit: 'retry' },
  { go: 'runs/retry?restored=no', do: 'Kept work is dimmed, and what runs is marked. DWH01 was not restored. Press <b>Retry from "Merge order lines" on rune-prod</b>.', hit: 'go' },
  { go: 'runs/live?t=38', do: '1263 went on at SE, part 4, and is at part 6 already. Press <b>Watch it run</b>.', hit: 'play' },
  { go: 'jobs/job?case=retried', do: 'The job says it in one line: failed at 02:19, finished at 08:48. The next start is tomorrow at 02:15, as always.', hit: 'say' },
  { go: 'graph/add-step?sel=reached&tools=1&pop=add:reached&q=select sum(max_size - size) / 128 from sys.database_files&nopanel=1', do: 'So load-orders should look before it loads. Paste SQL on the canvas, and the list offers <b>Query with this SQL</b>.', hit: 'put' },
  { go: 'graph/branches?g=customers&sel=many', do: 'An <b>If</b> reads the number and ends the graph with your own words. check-customers does this with its duplicates.' },
  { go: 'insight/loads?tab=fresh&after=1', do: '08:50. And a check tells when a table is too old, whatever the reason. The night never reached it. The retry did, and it passed.' }
] })

flow('all/empty-to-nightly', { title: 'From an empty project to a job that runs every night', who: 'Kari, then Jonas', text: 'Create, load, test, commit, deploy, schedule. The new project shows the first steps. After that the walk uses projects of Acme that are further along.', steps: [
  { go: 'shell/new-project', do: 'A name, and which server each connection means on this computer. The files it makes are listed. Press <b>Create returns-portal</b>.', hit: 'create' },
  { go: 'graph/canvas?g=made&sel=&pop=add:&q=', do: 'The canvas is empty and the cursor waits in the list. Type what the first step does.' },
  { go: 'graph/canvas?g=made&pre=two&sel=read', do: 'Two words, two steps, and the wire between them came by itself. Each card says what is still missing.' },
  { go: 'rows/source-sql?st=new', do: 'What a new source asks: a connection, then a table or a query. Pick a table, or paste SQL.' },
  { go: 'rows/create-table?kind=draft&key=1', do: 'No target table yet? Its types come from the rows, each with the reason. Press <b>Create stg.Invoice on DWH01-TEST</b>.', hit: 'create' },
  { go: 'graph/before-run?tab=changes', do: 'Before the first run: what will change, where and how. Press <b>Run load-orders on this computer</b>.', hit: 'start' },
  { go: 'graph/canvas?sel=load&run=57', do: 'It ran. The counts stand on the wires, and 3 bad rows went to a file.' },
  { go: 'code/tests?dlg=make&open=repeated', do: 'Keep some of those rows as a test. Correct a number if the run was wrong, then press <b>Make the test</b>.' },
  { go: 'shell/git', do: 'The changes are listed in words, not only as lines. Press <b>Commit 4 files</b>.', hit: 'commit' },
  { go: 'servers/deploy?st=prep', do: 'Deploy to Production. All checks ran by themselves, and one value is missing. Type 10000.', hit: 'value' },
  { go: 'servers/deploy?st=prep&bv=10000&sec=graphs', do: 'Nothing else is in the way. Press <b>Submit finance 41 to rune-prod</b>.', hit: 'submit' },
  { go: 'servers/deploy?as=jonas&sec=know', do: 'Jonas opens the same document. Three things are worth knowing. After that, press <b>Approve finance 41 on rune-prod</b>.', hit: 'approve' },
  { go: 'jobs/new-job?graph=price-returns&when=daily&time=02:15', do: 'A graph that is live can get a job. Every day at 02:15. The next five starts and their data are written out. Press <b>Create on rune-prod</b>.', hit: 'create' },
  { go: 'jobs/timeline?span=next', do: 'The next 24 hours on a clock. Planned starts are hollow, so you see what else runs at that time.' }
] })

flow('all/leave-ssis', { title: 'Move an SSIS package and its SQL Server Agent job', who: 'Kari, with Mateo', text: 'First the job moves, and the package stays as it is. Later the package becomes a graph, and both run side by side until the rows are equal.', steps: [
  { go: 'jobs/agent-move', do: 'The jobs of DWH01, read from Agent. DW - Load suppliers runs a package. Press <b>Read 7 jobs</b>.', hit: 'next' },
  { go: 'jobs/agent-move?st=2', do: 'The old steps on the left, the graph on the right. Press step 2, the package, and see where it went.', hit: 'old2' },
  { go: 'jobs/agent-move?st=3', do: 'Plain files: one graph for each job, and its SQL beside it. Press <b>Write 16 files</b>.', hit: 'next' },
  { go: 'servers/connection?c=ssis&as=mateo', do: 'In Production the worker cannot sign in to SSIS01 any more. The test names the account and has the statement ready. Mateo may not run it, so press <b>Send it to Jonas Lind</b>.', hit: 'runsql' },
  { go: 'servers/connection?c=ssis&ran=1&t_ssis=done&as=mateo', do: 'Jonas ran the statement. Mateo tested again, from the machine that will run the package at night.' },
  { go: 'jobs/agent-move?st=5', do: 'The new job is there, disabled. Press <b>Run and compare on rune-dev</b>.', hit: 'c1' },
  { go: 'jobs/agent-move?st=5&c1=1&c2=1&c3=1', do: '4,812 rows on both sides, none differs. It is off in Agent, so it cannot run twice. Press <b>Enable DW - Load suppliers on rune-prod</b>.', hit: 'c4' },
  { go: 'insight/package-step?st=run', do: 'A package runs like any other step: its progress, its parameters, and the link to the SSISDB execution. This one belongs to Month-end sales. Press <b>Open the package</b>.', hit: 'openpackage' },
  { go: 'insight/ssis-assessment', do: 'Later, a package itself becomes a graph. Each of the 19 parts of LoadCustomers has an answer. Press <b>Write the graph...</b>.', hit: 'write' },
  { go: 'insight/ssis-assessment?dlg=write', do: 'The graph writes to a table of its own, and the package is not changed. Press <b>Write the graph</b>.', hit: 'writeit' },
  { go: 'insight/ssis-assessment?written=1', do: 'Two new files, with 5 to-dos. The graph has not run yet. Press <b>Run it here</b>.', hit: 'runit' },
  { go: 'insight/ssis-assessment?written=1&ranAt=08:43', do: '38 seconds later both tables are filled. Press <b>Compare</b>.', hit: 'compare' },
  { go: 'insight/ssis-assessment?written=1&cmp=1', do: 'Three names differ, and the reason is there: in SSIS, text + NULL is NULL. Press <b>Accept this difference</b>, or <b>Make it as in SSIS</b>.' },
  { go: 'insight/ssis-assessment?written=1&cmp=equal', do: 'Made as in SSIS and run again, all 48,213 rows are equal. Now the job can use the graph.' }
] })

flow('all/wrong-price', { title: 'A wrong price, from the failing test to Production', who: 'Kari, then Jonas', text: 'A discount code that stands twice is taken off twice. Find the row, fix one line, see what the fix changes, bring it to Production, and load the old rows again.', steps: [
  { go: 'code/tests?open=repeated', do: 'The test expects 510.95 and gets 459.85. The turns below show XMAS10 twice.' },
  { go: 'code/debug-rows', do: 'The same in a run with real rows: it stops at the row that matches. Press <b>Step through Price line with this row</b>.', hit: 'stepin' },
  { go: 'code/debug-function?at=6&look=2&dock=turns', do: 'You can look back two nodes. The value before and after each turn stays in the table below.' },
  { go: 'code/script-editor?which=discounts&add=1&dock=tests', do: 'The list of codes needs one more line. Take <b>Distinct</b> from the suggestions.', hit: 'distinct' },
  { go: 'code/debug-function?fix=1&at=5&dock=turns', do: 'The same row again: two turns, and 510.95.' },
  { go: 'code/tests?open=repeated&fix=1', do: 'The test passes. Press <b>Run all 10</b>, and the others pass too.', hit: 'runall' },
  { go: 'shell/git', do: 'Read what changed since the last commit, then press <b>Commit 4 files</b>.', hit: 'commit' },
  { go: 'shell/git?ahead=1&push=no', do: 'The push is refused, because others were faster. Press <b>Pull, then push</b>.', hit: 'pullpush' },
  { go: 'servers/deploy?st=prep&bv=10000&sec=graphs', do: 'Submit it to Production. A release looks like this one, finance 41: which graphs change, and which stay identical. Press <b>Submit finance 41 to rune-prod</b>.', hit: 'submit' },
  { go: 'servers/deploy?as=jonas&sec=tests', do: 'Jonas sees the tests that ran on exactly this build.', hit: 'chk-tests' },
  { go: 'servers/deploy?as=jonas&dlg=sign', do: 'A fresh sign-in, for this release and nothing else. Press <b>Sign in and approve finance 41</b>.', hit: 'sign' },
  { go: 'servers/deploy?as=jonas&st=live', do: 'Live. Tonight Nightly orders uses it.' },
  { go: 'runs/saved-values?sel=NO&back=21', do: 'The rows with the old price are still in the table. Finish 1234 first. Then set the saved value back, and the next start reads them again.' }
] })

flow('all/old-release', { title: 'Fix the release that runs, while main is further on', who: 'Kari, then Jonas', text: 'Card settlement should look up a lost answer by itself, from tonight. main already holds things that nobody approved, so the fix starts from finance 40, and must not get lost afterwards.', steps: [
  { go: 'runs/unknown', do: 'A person has to look whether the batch arrived. The button at the top says what should change: <b>Let Varia look by itself next time</b>.' },
  { go: 'servers/releases', do: 'Production has finance 40, and Test has 41 with two other graphs. <b>Fix this release</b> stands in the panel.' },
  { go: 'shell/fix-release', do: 'The new branch starts from the commit that is live, in a folder of its own. Your four changed files stay where they are. Press <b>Make fix/finance-40</b>.', hit: 'make' },
  { go: 'shell/fix-release?done=1', do: 'One setting is changed: look it up with a query. Press <b>What it changes</b>.', hit: 'diff' },
  { go: 'shell/fix-release?done=1&diff=1', do: 'Two files and a handful of lines against finance 40. Nothing from main came along.' },
  { go: 'code/tests?open=card', do: 'What does the test of this graph say? It passes, and the page names what it does not cover: the step that posts.' },
  { go: 'servers/deploy?as=jonas&dlg=sign', do: 'Jonas approves a fix like every release, with a fresh sign-in. The screen shows finance 41, and the fix becomes finance 42. Press <b>Sign in and approve finance 41</b>.', hit: 'sign' },
  { go: 'servers/releases?fix=1', do: 'After it went live, a mark at the top keeps saying that the fix is not on main yet.' },
  { go: 'servers/deploy?case=fix&as=jonas', do: 'This is why it matters: finance 41 was built before the fix and would take it out again. The check says so before anybody approves.', hit: 'chk-fix' },
  { go: 'shell/fix-release?done=1&live=1&pop=fix', do: 'Press <b>Merge into main</b>, and make a new release from there. Then nothing is lost.', hit: 'tomain' }
] })

flow('all/unknown-payment', { title: 'Did the money go out?', who: 'Priya, then Kari', text: 'The connection to the bank broke after the commit was sent. Nothing is sent again by itself, and nobody has to guess.', steps: [
  { go: 'jobs/alerts?as=priya&row=unk', do: 'Since 04:03 the result of Post settlement is unknown. After 45 minutes the next person was told too, and nobody has taken it. Press <b>Seen it</b>.', hit: 'seen' },
  { go: 'jobs/job?job=Card settlement', do: '08:42. Kari takes it over. The job waits. Tomorrow at 04:00 it starts only if this is settled.', hit: 'say' },
  { go: 'runs/start?job=settle', do: 'Run it again by hand? The button is off and says why: the old commit may still arrive.' },
  { go: 'graph/call-and-tell?sel=post', do: 'A step that moves money is set like this: no retries, and <b>Ask a person</b> if the result is unknown.' },
  { go: 'runs/unknown', do: 'What was sent, to which server, and at which millisecond. Press <b>Run it here</b> to look for the batch with your own sign-in.', hit: 'look' },
  { go: 'runs/unknown?looked=1', do: 'One row, 1,204 payments, the same amount. Choose <b>It arrived</b>.', hit: 'arrived' },
  { go: 'runs/unknown?looked=1&ans=yes', do: 'The canvas shows what runs next. The button says what your answer does. Press <b>Count it as posted, and go on</b>.', hit: 'settle' },
  { go: 'runs/unknown?settled=1', do: 'Who said it, when and why is kept. The other steps ran, and the alert closed.' },
  { go: 'shell/fix-release?done=1', do: 'Next time nobody has to look: the step gets a query that answers the question.' },
  { go: 'runs/unknown?late=1', do: 'And with the wrong answer? If the old worker comes back at 09:16 and knows better, the execution says so, and hands you the query that finds the second batch.' }
] })

flow('all/lost-machine', { title: 'A rollout, and one machine stops answering', who: 'Mateo, then Priya', text: 'shop 2026.12.3 goes to eight web machines. In the last batch web-06 disappears in the middle of a restart.', steps: [
  { go: 'hosts/preview', do: 'What would change on each machine. web-08 is one version behind, so it stands apart. Press <b>Apply to 8 machines</b>.', hit: 'apply' },
  { go: 'hosts/built-files?as=mateo&v=2026.12.3', do: '08:42. The version was built once and approved once, and 4 of 8 machines have it by now. The hash says that they all get the same files.', hit: 'v2026.12.3' },
  { go: 'graph/for-each-target?sel=host&run=1260&as=mateo', do: 'The rule for trouble is in the graph: 1 machine, then 3, then the rest, and stop at the second that fails.' },
  { go: 'hosts/rollout-live?at=b', do: '08:43. No contact with web-06 since the restart was sent. The others go on.', hit: 'say' },
  { go: 'hosts/machines?at=c&f=look&m=web-06', do: '08:45. In the list of machines web-06 stands on top, with what is owed there. Press <b>Open web-06</b>.', hit: 'open' },
  { go: 'hosts/machine?m=web-06&at=c&as=priya', do: 'Everything Varia did on this machine, and the one thing nobody knows.' },
  { go: 'hosts/rollout-live?at=c&as=priya', do: 'The rollout asks for a person instead of sending the restart again. Priya presses <b>Settle web-06</b>.', hit: 'settle' },
  { go: 'hosts/unknown-host', do: 'Before you decide, let Varia look once more. Press <b>Look at web-06 now</b>.', hit: 'look' },
  { go: 'hosts/unknown-host?look=still', do: 'Still no answer. You could decide now, with a reason. Or wait a little, and press <b>Look at web-06 now</b> again.', hit: 'look' },
  { go: 'hosts/unknown-host?look=up', do: 'It answers. shop runs since 08:43:01, after the command was sent, so the restart was done. The rollout goes on by itself. Press <b>Back to the rollout</b>.', hit: 'back' },
  { go: 'hosts/versions?at=d', do: '08:52. Mateo looks once more. All eight have 2026.12.3, with the time and the execution for each.' },
  { go: 'hosts/run-on-some?at=d&t=web-06', do: 'The other way, if web-06 had stayed silent and was left out: later, <b>Not done</b> picks only that machine. Press <b>Run on 1 machine on rune-prod</b>.', hit: 'run' }
] })

flow('all/one-address', { title: 'One address changes for four projects', who: 'Mateo', text: 'The mail server moves. No graph is opened: the address belongs to the environment. It goes live with a release for each project, and one approval covers them all.', steps: [
  { go: 'shell/project-settings?sel=c:mail&as=mateo', do: 'In the project, mail is only a name. Seven graphs of finance use it, and each environment says where it leads.', hit: 'slot-mail' },
  { go: 'servers/environment?as=mateo&c=mail', do: 'In Production it is one line, used by all 4 projects. Type the new server here.', hit: 'address' },
  { go: 'servers/environment?as=mateo&c=mail&c_mail_Server=smtp2.acme.example', do: 'The saved password was for the old address, so it is not sent to the new one. Type it again.', hit: 'pw' },
  { go: 'servers/environment?as=mateo&c=mail&c_mail_Server=smtp2.acme.example&c_mail_pw=x&t_mail=done', do: 'Tested from the worker that will send the mail, step by step. Press <b>Save on rune-prod...</b>.', hit: 'save' },
  { go: 'servers/connection?as=mateo&c=mail&pend=mail&P_mail_Server=smtp2.acme.example', do: 'Saved, but the live releases still use the old address. Press <b>Submit the new mail address for 4 projects</b>.', hit: 'makerel' },
  { go: 'servers/environment?as=mateo&c=mail&pend=mail&mk=1&P_mail_Server=smtp2.acme.example', do: 'All four are named. Only the address changes, and Jonas or Aisha approves them together.', hit: 'pend' },
  { go: 'jobs/who-is-told?tab=channels&as=mateo', do: 'The mails of the alerts have an address of their own, and it is still the old one. Change it too, then press <b>Send a test to me</b>.', hit: 'test' },
  { go: 'runs/execution-values?v=mail&as=mateo', do: 'Each execution keeps where its connections led. The mail of last night went through the old server.' },
  { go: 'servers/audit?q=warehouse&as=mateo', do: 'An address that changed earlier, in the audit record: who, when, before and after, and who allowed it.' }
] })

flow('all/changes-only', { title: 'A new table, loaded with changes only', who: 'Kari', text: 'Stock levels change all day. Copy the table once, then move only what changed, without a gap and without loading anything twice.', steps: [
  { go: 'rows/changes?st=start', do: 'From, to, key, and where the position is kept. Four answers. Press <b>Draw the steps</b>.', hit: 'draw' },
  { go: 'rows/changes?st=off', do: 'The first run stops: the source does not track its changes yet. The script for its owner is ready to copy.' },
  { go: 'rows/changes', do: 'With tracking on, the first execution copies the whole table, and later ones read what changed. Execution 54 read 5,102 changes. Select <b>Apply to StockLevel</b>.', hit: 'apply' },
  { go: 'rows/changes?tab=sql', do: 'The exact SQL. The upper end is read first, so nothing falls between two executions.' },
  { go: 'rows/changes?st=none', do: 'Nothing new is a normal answer. The position still moves on.' },
  { go: 'rows/changes?st=old', do: 'If it stood still for 5 days, the changes in between are gone. It stops and says so. Press <b>Start a new first copy</b>.', hit: 'firstcopy' },
  { go: 'rows/compare?st=equal', do: 'Is the copy right? Compare left and right by key. Here with the customers: no differences in 412,806 rows.' },
  { go: 'jobs/schedule?ev=Every 15 minutes', do: 'A schedule for it, like this one of Sync loyalty: every 15 minutes in the day. The next 20 starts are listed.', hit: 'say' },
  { go: 'runs/saved-values', do: 'In Production, all saved positions in one list: how far, by which execution, and how far behind.' }
] })

flow('all/library-shape', { title: 'A shared piece changes shape', who: 'Kari', text: 'Clean address needs the country to find a region. Everyone who calls it must send one more column. One place lists them all.', steps: [
  { go: 'code/blueprint-editor?file=clean&sel=region&err=1&dock=problems', do: 'The C# reads CountryCode, and nobody sends it. Press <b>Add CountryCode to what it takes</b>.', hit: 'addcol' },
  { go: 'shell/uses', do: 'Who calls it? Three graphs and a test here, and three jobs on the servers.' },
  { go: 'code/blueprint-editor?file=clean&extra=1&dock=changes', do: 'Four changes that callers will notice, compared with what is live. Press <b>See what 3 callers need</b>.', hit: 'changes' },
  { go: 'code/contract-changes?sel=invoices&a=1&c=1&change=0', do: 'Two callers have a fix already. The invoice file has no country, so choose for that one.', hit: 'choose' },
  { go: 'code/contract-changes?sel=invoices&a=1&c=1&b=optional&change=0', do: 'Every caller has a fix now. Press <b>Apply 3 fixes in 3 files</b>.', hit: 'apply' },
  { go: 'code/contract-changes?done=1&sel=load&change=0', do: 'Applied. Each caller shows its new line in the file. One <b>Undo</b> takes all of it back.' },
  { go: 'code/tests?filter=touched&open=late', do: 'Only the tests that these files touch. late-orders runs the whole graph with the new shape.' },
  { go: 'shell/libraries?brk=1&sel=messaging', do: 'The same for a library beside your project: Mateo changed messaging, and three of your graphs must send one value more. Press <b>Fix 3 callers</b>.', hit: 'fix' },
  { go: 'shell/libraries?brk=1&sel=messaging&fixed=1', do: 'Fixed in three files, without opening one of them.' },
  { go: 'servers/releases', do: 'A project takes its libraries along in its release. finance gets the change when finance is deployed, and the others when they are.' }
] })
