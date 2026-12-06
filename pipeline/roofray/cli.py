"""`roofray run <area> [--stage S] [--force]`"""

from __future__ import annotations

import logging

import typer

from roofray.config import AREAS, load_area
from roofray.stages import STAGES, refresh_index, run_stage

app = typer.Typer(add_completion=False, no_args_is_help=True)


@app.callback()
def main(verbose: bool = typer.Option(False, "-v")) -> None:
    logging.basicConfig(level=logging.DEBUG if verbose else logging.INFO, format="%(asctime)s %(name)s: %(message)s",
                        datefmt="%H:%M:%S")


@app.command()
def run(area: str, stage: str = typer.Option(None, help="|".join(STAGES)), force: bool = False) -> None:
    """Run the pipeline (or one stage) for an area."""
    if area not in AREAS:
        raise typer.BadParameter(f"area must be one of {AREAS}")
    a = load_area(area)
    if stage and stage not in STAGES:
        raise typer.BadParameter(f"stage must be one of {STAGES}")
    for s in [stage] if stage else STAGES:
        run_stage(s, a, force=force)
    if not stage or stage == "export":
        refresh_index()


if __name__ == "__main__":
    app()
