# iCode

iCode is an open-source coding agent for Visual Studio Code. You describe a
task in the chat. iCode reads your code, edits files, runs commands and tells
you what it did, using a language model you choose with your own API key.

This is an early version. By default iCode changes files and runs everyday
commands without asking, and commands do not run in a sandbox. Choose **Ask**
under the message box to be asked first. Keep your work in version control, and
look at what changed before you commit it.

## Get started

1. Open a project folder and trust it when VS Code asks.
2. Open a file and press the iCode icon at the top right of the editor. The chat
   opens in its own column beside your files. With no file open, run
   `iCode: Open iCode` from the Command Palette.
3. Press **Add API key** and paste a key. When iCode finds a key or a model
   server on your computer, the button reads **Choose a key** and lists them.
4. Choose a model, then type a task. To start without changing anything, try
   `Explain what this project does and how to run its tests`.

Press **Stop** or Escape to end a reply. iCode is also a view in the secondary
side bar, if you prefer it there.

## What it can do

| Area          | What iCode does                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Files         | Reads, searches, edits and creates files in the folders you have open.                                                      |
| Images        | Paste, drop or pick them in the message box. iCode also looks at image files of your project.                               |
| Commands      | Runs them on your computer, with the output shown as it comes. A server or watcher can keep running while the chat goes on. |
| Undo          | Say in any words that you do not want a change, and your files are put back. See the known limits below.                    |
| Chats         | Saves them on your computer. Several can work at the same time.                                                             |
| Long chats    | Goes on when a chat fills the model: the model writes itself a note and works from it. You still see the whole chat.        |
| Project rules | Follows the `AGENTS.md` files of your project.                                                                              |

## Ask and Auto

The button under the message box sets how much iCode asks.

|                                                                                  | Ask         | Auto (the default)                                                                                                                                                       |
| -------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Changes to files, and undoing them                                               | Asked about | Made at once, except changes that cannot be undone and files that can make code run on your computer, such as those in `.vscode`: asked about, unless you asked for them |
| Commands that only look                                                          | Run         | Run                                                                                                                                                                      |
| Known everyday commands, such as tests, builds, `git add` and `git commit`       | Asked about | Run                                                                                                                                                                      |
| Installs, commands left running, and commands that are risky or unknown to iCode | Asked about | Asked about, unless you asked for exactly this                                                                                                                           |

When you tell iCode to do something, it does it. If you write "delete
`old-notes.txt`", Auto deletes that file without asking you again. Before it
would ask, the model you use reads whether your own messages already ask for
exactly this command, or for exactly this change to a file, with the lines it
takes out and puts in. This takes a moment and a small request. Anything wider
than you asked for, or that was only the model's idea, is still asked about, and
so is anything it is not sure of, a command that already ran well in the same
reply, and a change or a chat too long to be read whole. You can also write "ask
me before you run anything".

iCode asks in the chat, and shows the exact command in a box, or the change.
Answer in your own words. The model you use reads your answer together with the
question, and only a clear yes runs the command or makes the change, as shown. You can also say no,
ask what it does, or say what to do instead. When it is not clear that you
agreed, nothing is done. If your answer cannot be read, for example
because the model takes too long, a plain `yes` or `ok` still counts.

**The limits of Auto.** iCode decides by reading the words of a command, and a
model reads yours. Both can be wrong. That helps against accidents. It is no security barrier: a project's own scripts can
do anything your account can do, and iCode does not see inside them. Ask shows
you more commands before they run, but a command you approve has the same
access. Open code you do not trust only in a virtual machine or container.

## Models

| Provider                                                     | How to connect                                                    |
| ------------------------------------------------------------ | ----------------------------------------------------------------- |
| Anthropic                                                    | An API key                                                        |
| OpenAI                                                       | An API key                                                        |
| Others with an API in OpenAI's format                        | An API key, and the address when iCode does not know the provider |
| A model server on your computer, such as Ollama or LM Studio | Found when it is running on its usual port                        |

The provider bills you for what you use. The model has to support tool use for
iCode to work on files. To look at images, it has to support those as well. When
the provider refuses an image, iCode says so and the model answers without it.

## Your data

- Your messages with their images, the project rules, and the files and command
  output the model asks for are sent to the provider you choose. With a model
  that runs on your computer, they are not sent to a provider.
- iCode collects no usage data and has no server of its own.
- API keys are kept in the secret storage of VS Code. Each key is sent only to
  the address it was saved with.
- Files that usually hold secrets, such as `.env` and private keys, are
  recognised by name and kept from the model's file tools. A command can still
  read them, including one that Auto runs without asking, and its output goes to
  the provider.
- Chats are saved on your computer until you delete them, in the folder `.icode`
  of your home folder. Each chat is a file of its own, with a folder beside it
  for its images. Chats saved by an earlier
  version are not shown any more. Their file stays in VS Code's storage folder,
  and iCode neither changes nor deletes it.
- A chat is listed where the same folders are open as when it began. Chats begun
  with no folder open have a list of their own, in every window with no folder
  open. When the open folders are not on the computer iCode runs on, chats are
  not saved, and iCode says so under the message box.
- To be able to undo, iCode keeps copies of your project's files, except those
  Git ignores, in the same folder. They can stay there for about 30 days after
  you last use the project.

## Requirements

- VS Code 1.134 or newer.
- Windows, macOS or Linux. Commands run in PowerShell on Windows, and in your
  bash or zsh on macOS and Linux. With another shell, iCode uses bash or sh.
  Your shell's startup files are not loaded, so your aliases are missing.
- Git 2.32 or newer, to undo what a command changed as well. Without it, only
  the edits iCode made itself can be undone.

## Known limits

- Undo works until VS Code is closed or reloaded. It covers the files of your
  project. A file you changed since, or one that changed while a command ran, may
  hold your own work, so it is put back only after you say yes, in both modes.
  When one of the files is open with unsaved changes, nothing is undone until you
  save it or give the changes up.
- A chat can be open in two windows, and one of them writes in it at a time.
  After the other window went on with it, your next message here stops the
  commands left running from here, and changes made from here can no longer be
  undone.
- Of what a command changed, undo leaves out files that Git ignores, new files
  over 2 MB, and anything a command left running writes.
- The chat has no answer yet that allows a command for good. The setting
  `icode.allowedCommands` does.
- In a remote window, model servers on your computer are not looked for.

## Help

Report a problem or ask for a feature in the
[issues](https://github.com/najmulhasan-code/iCode/issues).

## License

[MIT](https://github.com/najmulhasan-code/iCode/blob/main/LICENSE). The packages iCode includes are named in
[THIRD_PARTY_NOTICES.md](https://github.com/najmulhasan-code/iCode/blob/main/packages/vscode/THIRD_PARTY_NOTICES.md).
