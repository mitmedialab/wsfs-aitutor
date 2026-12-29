# Known limits
<!-- nav: Known limits -->

This is what the design does **not** do, as far as anybody has found. [SYNCING.md](SYNCING.md#known-limits) has the same list with the names of the functions. Here the limits are sorted by what they cost, so that you can decide about each: live with it, or ask for it to be changed.

Each has a letter, so that you can name it.

## Words can be lost, or be there twice

These are the ones to read first. A to E need a crash or a restored backup at just the wrong moment. F, G and H don't.

**A. The host dies in the middle of a store, and everybody who had the words has left.** If the next host has loaded the document before that store arrives, the store is refused. What pages had sent only by the websocket since the store before is then on those pages alone. An open page brings it back, and so does a save. What neither has is gone from the document. *A page saves within two seconds of the first key, so this is about somebody's last second or two.*

**B. A backup is restored, and the words are on no page that is open.** Everything after the backup goes, except what open pages and browsers' own copies bring back. That covers more than files' texts:
- the histories since the backup, with whatever had been kept there and had left the screen;
- what was only on the screens of people who may read and not write, since they save nothing;
- what was only on a page that closed before it heard of the backup.

**C. A backup is restored in which the file is at the same version as now.** Then nothing tells a page that the server has forgotten anything. What saves kept beside the file had brought since is missing on the server until the host or another save brings it, or somebody opens the file again.

**D. A backup was made while a write from outside waited.** Put back, the write waits again. The new host makes it in the document, an open page brings the characters of the first time, and **the file says the write's words twice**. A write waits about a second while the host is up, and for as long as the host is away. A host that ran on through the restore would know that it had made the write, but only while it has the document open, and only for the newest thousand writes in it. (`restore.sh` stops the host, so it never knows.)

**E. A program's write that was made from a save kept beside the file, and a restore, at the same moment.** If the backup puts the file back at just the version that the save was typed on, before the write has its answer, the write is taken. What the save had typed is then there twice.

**F. Somebody is typing a line as a program writes that same line.** It may be there twice, once as each has it. The merge works by whole lines, and keeps both rather than guess.

**G. A write whose version is damaged isn't made in the document.** If the database can't read a version back, the host is told so (410) and gives the write up. It is in the file's history alone.

**H. Two characters can't be stored.** Postgres can hold neither U+0000 nor half of a surrogate pair. Each becomes `�` in a stored save. This is the one exception to "to the letter", and the screen and the save differ by it.

## What somebody sees may be behind, for a while

**I. The file can lack a classmate's words for about a second.** A save becomes the file when it knows the version before it. It can be one that hadn't got a classmate's last word yet. The host's next quiet store puts that right. **While people type on, there is no quiet store**, so it lasts until a newer save has the words. The save itself is right: it says what its author saw.

**J. Somebody who may only read can be left with a line that the file lacks.** A host that is killed may have passed a line on and not stored it. Whoever may write and has the line brings it back. If none of them has the file open, it stays on the reader's screen until they reload.

**K. A document that lacks earlier characters stops being merged into the file.** Everybody's saves are stored, but what several people type there at once isn't put together, until the one browser that has the characters opens the file again. If that browser's copy is gone, somebody has to copy the text into a new file by hand. The operator is told, and the students are not. ([When things go wrong](#failures) has the story, and DEPLOY.md the steps.)

**L. What a page left behind is saved by somebody else only if they can see that the file lacks it.** Their page reads the file's version first. While that can't be read, it saves nothing. When it does save, the version is in *their* name, with the origin `rescue`. Nobody knows whose typing it was.

## Things that are refused

**M. A program that writes a file again and again without reading it** gets a `PermissionError` from the moment somebody else changes that file, unless the file is open in a tab on that page. Each text it writes after that is in the file's History alone. *This is the price of never writing over what the program hadn't seen.*

**N. One save can bring at most about 12 MB that the server doesn't have yet.** You asked for no size limit on live text, and the text has none of its own. But an update carries every deletion there ever was in its document, so a file that was edited in many thousands of places has large ones. The page doesn't send a larger one, and says "Not saved" and why:

```snippet
file: frontend/src/lib/wsfs/mutations.ts
from: if (isTooLong(typed.text)) throw new NotStored(
lines: 3
```

While the host is up, the file gets the typing from there. A text of more than 64 MB is refused too, as one request can't carry it.

**O. A text of 60,000 bytes or more may not get out of a page that is closing.** Browsers let a request outlive its page only if it is smaller. A larger one is sent the ordinary way, which may be cut off, and then the next visit from that computer sends it. *If the student never comes back to that computer, the last two seconds of typing are there and nowhere else, unless the host had them.*

## What it costs

**P. A large file is expensive to have open.** The host has the whole document in memory. It sends all of it to the backend at every store, at least every five seconds while people type, and each save sends the whole text. The document's record of what was typed and deleted is never trimmed. The host's memory with a whole class in it has not been measured.

**Q. While the host is away, pages ask the backend for the whole document.** Each page that has the file open asks every two to four seconds while others type, and less and less often, down to every 15 to 30, while the answers bring nothing. Twelve people in one file make about three such questions a second.

**R. One host, and one backend.** With two hosts, people in the same file could be on different ones, and would not see each other type. A second backend is safe for what is stored, but a page's event stream hears only of what its own backend stored. *This is the limit on growing: a bigger machine, not more machines.*

## Structured files: decks, boards, notebooks

Two people who edit one JSON file at once can leave a text that doesn't parse. The editors put most of that right themselves. What they don't:

**S. The tree view of a plain JSON file can lose an item** when several people change one list at once. It has no way to tell what an item is.

**T. A few letters can be left between two cards** when people change and move the same few cards faster than they hear each other. The file then doesn't read, the editor says so, and somebody has to delete them.

**U. In the minute after two people's changes crossed, a piece of somebody's unfinished line can be taken out**, if the text doesn't read just then. And if the person who removed something closes the file before the other's typing arrives, nobody tidies up, and what was typed stays where it landed.

**V. A file that nobody has open isn't tidied** until somebody opens it, since it takes an editor to do it.

## What rests on trust

**W. Somebody who may write to a file, and builds their own updates, can take a classmate's client id in the live document.** What the classmate types next is then taken for something that the document already has. It is in their saves, and so in History, and not in the file. It takes a person who writes their own client, and who may delete the file's whole text anyway. It can't touch a version or a snapshot ([History](#history)).

## If you want to change some of them

They are not all alike. **I, L, N, O and M are choices:** each is what another rule costs, and the rule is worth looking at first. **B, C, D and E need a restore**, so the cheapest cure is a rare one, done with pages open and the host up. **P, Q and R are about size.** They matter if classes get larger or many people share one file, and measuring comes before changing. **S to V were there before this branch**, and belong to the editors and not to the host.

And there are the gaps in the evidence, which [the chapter before this one](#evidence) lists. No browser script runs in CI. That may be the limit most worth your time.
