<!-- Internal PR for the maintainer or authorized automation. Please use GitHub Issues for public feedback. -->

# Summary

Explain what changed and why.

## Type of change

- [ ] Bug fix
- [ ] New feature
- [ ] Refactor / internal improvement
- [ ] Documentation only

## How to test

Include commands or steps (or explain why testing is not needed).

```bash
vp run verify
vp run test
```

## Checklist

- [ ] Code, comments, and docs are in English
- [ ] App remains fully in-browser (no server upload)
- [ ] COOP/COEP headers intact when SharedArrayBuffer is required
- [ ] I used alias-based imports for cross-folder modules
- [ ] I ran relevant checks (`vp run verify`, focused tests, or explained why not)
- [ ] Docs updated if user-visible behavior changed
- [ ] `.github/SECURITY.md` reviewed if security/privacy behavior changed
