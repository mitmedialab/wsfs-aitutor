# How this workspace works

Everything here happens in this web page. There is nothing to install, and no
command line.

## Saving

Your work is saved as you type. There is no Save button.

To see or bring back an earlier version of a file, choose **Open this file's
history** above it.

## Writing notes

A file whose name ends in `.md` is Markdown, the way of writing that GitHub
uses. It opens with a preview beside it. The buttons above the file show the
text, both, or only the preview.

A picture shows in the preview if it is a file in your workspace. One from a
website is only linked to.

## Running a program

Open the file and press **Run**. What the program prints appears in the
terminal under the file, and if the program asks for input, that is where you
type it. **Stop** ends a program that is taking too long.

Your program runs inside your own browser, not on a server. That is why some
things that work on a computer set up for programming don't work here:

- one program can't start another, or be a web server;
- a program can't open a window of its own;
- the first run of each language takes longer, while it downloads.

If your program fails for a reason on this page, the mistake isn't yours.

## Python

You have Python 3.13 with its standard library. You never need `pip install`.

| Packages | Which |
| --- | --- |
| Just `import` it | numpy, pandas, scipy, scikit-learn (`sklearn`), matplotlib, sympy, pytest |
| Install it from your program | most packages written only in Python, such as seaborn (below) |
| Not available | flask, torch, tensorflow, tkinter, turtle |
| Doesn't work | threads, `subprocess`, fetching web pages with `requests` or `urllib`, and pygame's window: the program stops responding, so press **Stop** |

To install a package from your program:

```python
import micropip
await micropip.install("seaborn")

import seaborn
```

Files you put in the workspace open by name: `open("data.csv")`. Files your
program writes appear in the workspace.

## C and C++

- **Exceptions can't be caught.** A `throw` ends the program, even inside a
  correct `try`/`catch`. That includes `at()` with an index out of range, so
  check the index first.
- **`long` and `size_t` are 32 bits.** Use `long long` for 64.
- There are no threads.
- Files in the workspace open by name, and files your program writes are kept.

## Go

- The standard library is here. Other packages (`go get`) are not.
- There is no network.
- Files in the workspace open by name.

## Rust

- The standard library is here, with threads, and so are about 350 common
  crates, such as `rand`, `serde` and `regex`. There is no `Cargo.toml`: just
  `use` the crate.
- **A program can't reach the workspace's files.** Neither `std::fs` nor
  `include_str!` finds them. Write the data in the program as text, or type it
  in when the program asks.

## The tutor

If this activity has a tutor, it can read your files in this activity, what
your programs printed, and what your course's staff have written for you. It
may keep notes on how you are doing. You can read them from the **Files** menu.

What it can do depends on what you have open. To let it work with you on a
whiteboard, a deck of cards or a notebook, open that file before you ask.
