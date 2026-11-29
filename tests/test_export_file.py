import os
import shlex
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from stat import S_IMODE, S_ISDIR
from threading import Thread

import pytest

from scripts import save_private_export

DOC = Path(__file__).resolve().parents[1] / "docs/PERSONAL_DATA.md"


@pytest.mark.parametrize("mode", [0o644, 0o666, 0o000])
def test_documented_compose_export_replaces_public_file(tmp_path, mode):
    guide = DOC.read_text().split("## Temporary pronunciation recordings", 1)[1]
    command = guide.split("```bash\n", 1)[1].split("```", 1)[0]
    destination = tmp_path / "techcards-personal-data-v2.json"
    destination.write_text("old export")
    destination.chmod(mode)
    docker = tmp_path / "docker"
    response = (
        '{"format_version":2,"data":{"decks":[],"cards":[],"reviews":[],'
        '"error_logs":[],"sources":[],"recordings":[]}}'
    )
    docker.write_text("#!/bin/sh\nprintf '%s' " + shlex.quote(response))
    docker.chmod(0o700)
    (tmp_path / "scripts").symlink_to(DOC.parents[1] / "scripts", target_is_directory=True)

    subprocess.run(
        ["bash", "-ec", command],
        cwd=tmp_path,
        env={**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}"},
        check=True,
    )

    assert destination.read_text() == response
    assert S_IMODE(destination.stat().st_mode) == 0o600
    assert set(tmp_path.iterdir()) == {destination, docker, tmp_path / "scripts"}


def test_failed_export_keeps_previous_file_and_removes_partial_data(tmp_path):
    destination = tmp_path / "export.json"
    destination.write_text("previous export")
    destination.chmod(0o600)

    result = subprocess.run(
        [
            "python3",
            str(DOC.parents[1] / "scripts/save_private_export.py"),
            str(destination),
            "sh",
            "-c",
            "printf partial; exit 1",
        ],
        check=False,
    )

    assert result.returncode != 0
    assert destination.read_text() == "previous export"
    assert S_IMODE(destination.stat().st_mode) == 0o600
    assert list(tmp_path.iterdir()) == [destination]


@pytest.mark.parametrize(
    "response",
    [
        "not JSON",
        "[]",
        '{"format_version":2,"data":{}}',
        '{"format_version":2,"data":{"decks":[],"cards":[],"reviews":[],"error_logs":[],"sources":[]}}',
        '{"format_version":1,"data":{"decks":[],"cards":[],"reviews":[],"error_logs":[],"sources":[]}}',
    ],
)
def test_documented_export_rejects_invalid_response(tmp_path, response):
    guide = DOC.read_text().split("## Temporary pronunciation recordings", 1)[1]
    command = guide.split("```bash\n", 1)[1].split("```", 1)[0]
    destination = tmp_path / "techcards-personal-data-v2.json"
    destination.write_text("previous export")
    docker = tmp_path / "docker"
    docker.write_text("#!/bin/sh\nprintf '%s' " + shlex.quote(response))
    docker.chmod(0o700)
    (tmp_path / "scripts").symlink_to(DOC.parents[1] / "scripts", target_is_directory=True)

    result = subprocess.run(
        ["bash", "-ec", command],
        cwd=tmp_path,
        env={**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}"},
        check=False,
    )

    assert result.returncode != 0
    assert destination.read_text() == "previous export"
    assert set(tmp_path.iterdir()) == {destination, docker, tmp_path / "scripts"}


def test_rejects_world_writable_directory(tmp_path):
    directory = tmp_path / "shared"
    directory.mkdir()
    directory.chmod(0o777)
    result = subprocess.run(
        [
            "python3",
            str(DOC.parents[1] / "scripts/save_private_export.py"),
            str(directory / "export.json"),
            "printf",
            "data",
        ],
        check=False,
    )
    assert result.returncode != 0
    assert list(directory.iterdir()) == []


@pytest.mark.parametrize("change", ["inode", "mode", "owner", "links"])
def test_rejects_changed_temporary_file(tmp_path, monkeypatch, change):
    destination = tmp_path / "export.json"
    destination.write_text("previous export")
    monkeypatch.setattr(sys, "argv", ["save_private_export.py", str(destination), "download"])

    def download(command, *, stdout, check):
        stdout.write(b"new export")
        temporary = next(path for path in tmp_path.iterdir() if path != destination)
        if change == "inode":
            temporary.unlink()
            temporary.write_bytes(b"replacement")
            temporary.chmod(0o600)
        elif change == "mode":
            temporary.chmod(0o644)
        elif change == "links":
            os.link(temporary, tmp_path / "link")
        else:
            real_fstat = os.fstat
            output_fd = stdout.fileno()

            def changed_owner(fd):
                info = real_fstat(fd)
                if fd == output_fd:
                    fields = list(info)
                    fields[4] += 1
                    return os.stat_result(fields)
                return info

            monkeypatch.setattr(os, "fstat", changed_owner)

        return subprocess.CompletedProcess(command, 0)

    monkeypatch.setattr(subprocess, "run", download)
    assert save_private_export.main() != 0
    assert destination.read_text() == "previous export"


def test_syncs_file_before_replacing_and_directory_after(tmp_path, monkeypatch):
    destination = tmp_path / "export.json"
    destination.write_text("old")
    monkeypatch.setattr(sys, "argv", ["save_private_export.py", str(destination), "printf", "new"])
    synced = []

    def record_sync(fd):
        synced.append((S_ISDIR(os.fstat(fd).st_mode), destination.read_text()))

    monkeypatch.setattr(os, "fsync", record_sync)
    assert save_private_export.main() == 0
    assert synced == [(False, "old"), (True, "new")]


def test_replaces_symlink_without_writing_its_target(tmp_path):
    original = tmp_path / "original"
    original.write_text("keep")
    destination = tmp_path / "export.json"
    destination.symlink_to(original)

    save_private_export.save(destination, ["printf", "new"], None)

    assert original.read_text() == "keep"
    assert not destination.is_symlink()
    assert destination.read_text() == "new"
    assert S_IMODE(destination.stat().st_mode) == 0o600


def test_rejects_directory_destination(tmp_path):
    destination = tmp_path / "export.json"
    destination.mkdir()

    with pytest.raises(IsADirectoryError):
        save_private_export.save(destination, ["printf", "new"], None)

    assert destination.is_dir()
    assert list(tmp_path.iterdir()) == [destination]


def test_failed_file_sync_preserves_previous_export(tmp_path, monkeypatch):
    destination = tmp_path / "export.json"
    destination.write_text("previous export")

    def fail_sync(_fd):
        raise OSError("write failed")

    monkeypatch.setattr(os, "fsync", fail_sync)
    with pytest.raises(OSError, match="write failed"):
        save_private_export.save(destination, ["printf", "new"], None)

    assert destination.read_text() == "previous export"
    assert list(tmp_path.iterdir()) == [destination]


@pytest.mark.parametrize("status", [200, 403, 413, 500])
def test_documented_host_export_preserves_destination_on_invalid_http_response(tmp_path, status):
    guide = DOC.read_text().split("## Save an export on the host", 1)[1]
    command = guide.split("```bash\n", 1)[1].split("```", 1)[0]
    destination = tmp_path / "techcards-personal-data-v1.json"
    destination.write_text("previous export")
    (tmp_path / "scripts").symlink_to(DOC.parents[1] / "scripts", target_is_directory=True)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(status)
            self.end_headers()
            self.wfile.write(b"not JSON")

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            result = subprocess.run(
                ["bash", "-ec", command.replace(":8000/", f":{server.server_port}/")],
                cwd=tmp_path,
                check=False,
            )
        finally:
            server.shutdown()
            worker.join()

    assert result.returncode != 0
    assert destination.read_text() == "previous export"
    assert set(tmp_path.iterdir()) == {destination, tmp_path / "scripts"}
