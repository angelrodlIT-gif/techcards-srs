"""Save a command's stdout to a private file after the command succeeds."""

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path
from stat import S_IMODE, S_ISREG
from uuid import uuid4

COLLECTIONS = {"decks", "cards", "reviews", "error_logs", "sources"}


def reject_constant(_value):
    raise ValueError("Export contains a non-JSON number")


def validate_export(output, version):
    output.seek(0)
    try:
        payload = json.load(output, parse_constant=reject_constant)
    except (ValueError, RecursionError):
        raise ValueError("Expected a JSON personal data export") from None

    if (
        not isinstance(payload, dict)
        or type(payload.get("format_version")) is not int
        or payload["format_version"] != version
        or not isinstance(payload.get("data"), dict)
    ):
        raise ValueError(f"Expected a version {version} personal data export")
    data = payload["data"]
    collections = COLLECTIONS | {"recordings"} if version == 2 else COLLECTIONS
    for name in sorted(collections):
        rows = data.get(name)
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ValueError(f"Export has an invalid {name} collection")

    if version == 2:
        for clip in data["recordings"]:
            if (
                type(clip.get("card_id")) is not int
                or clip["card_id"] <= 0
                or not isinstance(clip.get("media_type"), str)
                or not isinstance(clip.get("audio_base64"), str)
            ):
                raise ValueError("Export contains an invalid recording")


def check_temporary_file(file_fd, directory_fd, name, owner):
    opened = os.fstat(file_fd)
    listed = os.lstat(name, dir_fd=directory_fd)
    if (opened.st_dev, opened.st_ino) != (listed.st_dev, listed.st_ino) or any(
        info.st_uid != owner
        or not S_ISREG(info.st_mode)
        or S_IMODE(info.st_mode) != 0o600
        or info.st_nlink != 1
        for info in (opened, listed)
    ):
        raise ValueError("Temporary export file changed before publication")


def save(destination, command, version):
    owner = os.geteuid()
    directory_fd = os.open(destination.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        directory = os.fstat(directory_fd)
        if directory.st_uid != owner or directory.st_mode & 0o022:
            raise ValueError("Export directory must be owned by you and writable only by you")

        name = f".techcards-export-{uuid4().hex}"
        file_fd = os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory_fd)
        try:
            with os.fdopen(file_fd, "w+b") as output:
                os.fchmod(file_fd, 0o600)
                status = subprocess.run(command, stdout=output, check=False).returncode
                if status:
                    raise ValueError(f"Export command failed with exit status {status}")
                if version is not None:
                    validate_export(output, version)
                output.flush()
                os.fsync(file_fd)
                check_temporary_file(file_fd, directory_fd, name, owner)
                os.replace(name, destination.name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
                os.fsync(directory_fd)
        finally:
            try:
                os.unlink(name, dir_fd=directory_fd)
            except FileNotFoundError:
                pass
    finally:
        os.close(directory_fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--format-version", type=int, choices=(1, 2))
    parser.add_argument("destination", type=Path)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if not args.command:
        parser.error("a command is required")

    try:
        save(args.destination, args.command, args.format_version)
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
