# Misplaced flag hint prints no values

A command flag placed before the command fails with a hint that names only the
first misplaced flag (when it is a declared flag) and shows where it belongs.
The hint never prints a value or any other token from the command line, in
text or JSON output.

Prerequisites: none (no cluster is contacted).

### Text hint names the flag and prints no value

```sh
c8 --baseUrl https://user:scnSecret1@example.com add profile x --password scnSecret2
```

exit: 1

```expect contains stderr
Flag --baseUrl must come after the command: c8ctl <command> [arguments] --baseUrl <value>.
```

```expect not-contains stderr
scnSecret
```

### JSON hint names the flag and prints no value

```sh
c8 --json --baseUrl https://user:scnSecret1@example.com add profile x --password scnSecret2
```

exit: 1

```expect contains stderr
"status":"error"
```

```expect contains stderr
Flag --baseUrl must come after the command
```

```expect not-contains stderr
scnSecret
```
