# iCode

iCode is an open-source coding agent for Visual Studio Code. You describe a
task in the chat. iCode reads your code, edits files, runs commands and tells
you what it did, using a language model you choose with your own API key.

This is an early version. Keep your work in version control, and look at what
changed before you commit it.

## Get started

1. Open a project folder and trust it when VS Code asks.
2. Press the iCode icon at the top right of the editor. The chat opens in its
   own column beside your files.
3. Press **Add API key** and paste a key, or choose a model server that runs on
   your computer.
4. Type what you want done.

iCode is also a view in the secondary side bar, if you prefer it there.

## What it can do

| Area          | What iCode does                                                                                                                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Files         | Reads, searches, edits and creates files in the folders you have open.                                                                                                          |
| Commands      | Runs them in PowerShell on Windows, and in your bash or zsh on macOS and Linux, with the output shown as it comes. A server or watcher can keep running while the chat goes on. |
| Review        | Shows what a reply changed, side by side with the files as they were.                                                                                                           |
| Discard       | Puts the files back as they were before a reply.                                                                                                                                |
| Chats         | Saves them on your computer. Several can work at the same time.                                                                                                                 |
| Project rules | Follows the `AGENTS.md` files of your project.                                                                                                                                  |

## Ask and Auto

The button under the message box sets how much iCode asks.

|                                                   | Ask                | Auto (the default)                     |
| ------------------------------------------------- | ------------------ | -------------------------------------- |
| Changes to files                                  | Shown to you first | Made at once, and you can discard them |
| Commands that only look                           | Run                | Run                                    |
| Known everyday commands, such as tests and builds | Asked about        | Run                                    |
| Commands that are risky or unknown to iCode       | Asked about        | Asked about                            |

A question appears in the chat with the exact command. Type `yes` to run it.
Any other answer refuses it, and iCode reads what you wrote.

**The limits of Auto.** iCode decides by reading the words of a command. That
helps against accidents. It is no security barrier: a project's own scripts can
do anything your account can do, and iCode does not see inside them. Commands
do not run in a sandbox. For code you do not trust, use Ask, or work in a
virtual machine or container.

## Models

| Provider                                                     | How to connect                                                    |
| ------------------------------------------------------------ | ----------------------------------------------------------------- |
| Anthropic                                                    | An API key                                                        |
| OpenAI                                                       | An API key                                                        |
| Others with an API in OpenAI's format                        | An API key, and the address when iCode does not know the provider |
| A model server on your computer, such as Ollama or LM Studio | Found when it is running on its usual port                        |

The provider bills you for what you use. The model has to support tool use for
iCode to work on files.

## Your data

- Your messages, the project rules, and the files and command output the model
  asks for are sent to the provider you choose. With a server on your computer
  they stay there.
- iCode collects no usage data and has no server of its own.
- API keys are kept in the secret storage of VS Code. Each key is sent only to
  the address it was saved with.
- Files that usually hold secrets, such as `.env` and private keys, are
  recognised by name and kept from the model's file tools. A command you allow
  can still read them.
- Chats are saved on your computer until you delete them.

## Requirements

- VS Code 1.134 or newer, on Windows, macOS or Linux.
- Git, to discard what a command changed. Without Git, only the edits iCode
  made itself can be discarded.

## Known limits

- Discarding works until VS Code is closed or reloaded. It covers the files of
  your project, and nothing a command did elsewhere.
- A question about the same command comes each time. There is no answer yet that
  allows it for good.

## Help

Report a problem or ask for a feature in the
[issues](https://github.com/najmulhasan-code/iCode/issues).

## License

[MIT](LICENSE). The packages iCode includes are named in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
