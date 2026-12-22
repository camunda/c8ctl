# Misplaced flag hint masks credentials

A command flag placed before the command fails with a hint that shows the
corrected order. The hint must never print a credential from the command line,
in text or JSON output: every flag value is shown as `***`.

Prerequisites: none (no cluster is contacted).

### Text hint masks the password and URL credentials

```sh
c8 --baseUrl https://user:scnSecret1@example.com add profile x --password scnSecret2
```

exit: 1

```expect contains stderr
Did you mean: c8ctl add profile *** --password *** --baseUrl ***
```

```expect not-contains stderr
scnSecret
```

### JSON hint masks the password and URL credentials

```sh
c8 --json --baseUrl https://user:scnSecret1@example.com add profile x --password scnSecret2
```

exit: 1

```expect contains stderr
"status":"error"
```

```expect contains stderr
--password *** --baseUrl ***
```

```expect not-contains stderr
scnSecret
```
