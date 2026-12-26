import hashlib
import base64
import platform
import shutil
import tarfile
import tempfile
from pathlib import Path
from urllib.request import urlopen


def main() -> None:
    if platform.machine() != "x86_64":
        raise RuntimeError("The pinned Claude image installer supports Linux x86_64 only")
    url = (
        "https://nexus.devops.foxconn.com/repository/npm-group/"
        "@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.332.tgz"
    )
    expected = "f4JWhzwYutJIHScC7/dYOPX6s28tt7ZADhsOi8zwOHq5fFPEuUeChh2NMfinSg0GrUckYxaeebC4h0DqiKzLcw=="
    with tempfile.TemporaryDirectory() as directory:
        archive = Path(directory) / "claude.tgz"
        with urlopen(url, timeout=120) as response, archive.open("wb") as output:
            shutil.copyfileobj(response, output)
        with archive.open("rb") as source:
            actual = base64.b64encode(hashlib.file_digest(source, "sha512").digest()).decode()
        if actual != expected:
            raise RuntimeError("Claude package integrity check failed")
        with tarfile.open(archive, "r:gz") as package:
            member = package.getmember("package/claude")
            if not member.isfile():
                raise RuntimeError("Claude package binary is not a regular file")
            source = package.extractfile(member)
            if source is None:
                raise RuntimeError("Claude package binary is missing")
            target = Path("/usr/local/bin/claude")
            with source, target.open("xb") as output:
                shutil.copyfileobj(source, output)
            target.chmod(0o755)


if __name__ == "__main__":
    main()
