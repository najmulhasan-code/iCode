<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/vscode/media/brand/wordmark/icode-wordmark-for-dark-160.png">
    <img src="packages/vscode/media/brand/wordmark/icode-wordmark-for-light-160.png" alt="iCode" width="328" height="80">
  </picture>
</p>

iCode is an open-source coding agent for Visual Studio Code. You describe a
task in the chat. iCode reads your code, edits files, runs commands and tells
you what it did, using a language model you choose with your own API key.

What it does, how to start, what it asks before doing and what it sends where
are in the [guide of the extension](packages/vscode/README.md).

## Status

Version 0.1.0, the first release, is being prepared. Until it is out, iCode can
be run from source.

## Run from source

You need Node.js 22.13 or newer and VS Code 1.134 or newer.

In this folder, run:

```sh
npm ci
npm run build
code --extensionDevelopmentPath="$PWD/packages/vscode"
```

A second VS Code window opens with iCode in it.

## Contributing

Bug reports and feature requests are welcome as issues. Pull requests are not
accepted at this time. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
