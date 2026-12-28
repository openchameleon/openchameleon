"""The tracked files of the repository, which `readmes.py` and `codemap.py` judge."""
import subprocess


def tracked_files(root):
    """The tracked paths of the repository at `root`, as git lists them. Raises when git cannot say."""
    result = subprocess.run(["git", "-C", str(root), "ls-files", "-z"], capture_output=True, text=True, check=True)
    return [p for p in result.stdout.split("\0") if p]
