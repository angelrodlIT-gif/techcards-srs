import os
import subprocess
from pathlib import Path
from stat import S_IMODE

DOC = Path(__file__).resolve().parents[1] / "docs/PERSONAL_DATA.md"


def test_documented_compose_export_replaces_public_file(tmp_path):
    guide = DOC.read_text().split("## Temporary pronunciation recordings", 1)[1]
    command = guide.split("```bash\n", 1)[1].split("```", 1)[0]
    destination = tmp_path / "techcards-personal-data-v2.json"
    destination.write_text("old export")
    destination.chmod(0o644)
    docker = tmp_path / "docker"
    docker.write_text("#!/bin/sh\nprintf '%s' '{\"format_version\":2}'\n")
    docker.chmod(0o700)
    (tmp_path / "scripts").symlink_to(DOC.parents[1] / "scripts", target_is_directory=True)

    subprocess.run(
        ["bash", "-ec", command],
        cwd=tmp_path,
        env={**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}"},
        check=True,
    )

    assert destination.read_text() == '{"format_version":2}'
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
