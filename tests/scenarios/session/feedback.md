# Feedback

`c8 feedback` opens the c8ctl GitHub issues page in the default browser, to
report a bug or request a feature.

Prerequisites: none. Opening a browser can't be automated, so the command
itself is a manual step.

### Help lists feedback

```sh
c8 help
```

```expect contains
feedback
```

### manual: Feedback opens the issues page

```sh
c8 feedback
```

Prints `Opening feedback page: https://github.com/camunda/c8ctl/issues` and
the page opens in the default browser. On a machine without a browser opener
(no `xdg-open` on Linux), it prints `Open this URL manually:` with the URL
instead and exits with code 0.

### manual: A dry run does not open the browser

```sh
c8 feedback --dry-run
```

Prints the URL and opens nothing, as `c8 open operate --dry-run` does. Known
bug: the browser opens (https://github.com/camunda/c8ctl/issues/1253).
