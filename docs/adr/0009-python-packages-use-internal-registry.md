# Python packages use internal registry

Python post-processing dependencies are supplied through Nexus Repository as the internal PyPI package registry with version locking and security scanning.

SQL APIs bind to explicit package versions so production behavior is reproducible, reviewable, and rollback-friendly instead of floating with the newest uploaded dependency.

Package versions are scanned with `pip-audit` and OSV-Scanner. Runtime images and file system artifacts are scanned with Trivy. Long-term dependency governance should support SBOM tracking through Dependency-Track when available.
