/**
 * Verbatim stdout of `micromamba 2.10.0 create --dry-run --json --platform osx-arm64
 * --override-channels -c conda-forge -c bioconda r-base r-omicwas r-mass` (exit 1, empty
 * stderr), captured 2026-12-28. This is the shape the local solver (`envs/solve.ts`) sees.
 */
export const MAMBA_JSON_MISSING_OMICWAS = `{
    "log_history": [
        {
            "level": "error",
            "location": "/opt/conda-bld/micromamba_1797879672702/work/mamba/libmamba/src/api/utils.cpp:721:13 bool mamba::handle_unsolvable_with_retry(solver::libsolv::Solver::Outcome &, const Palette &, bool, bool, bool, std::size_t &, solver::libsolv::Database &, const std::function<void ()> &, const std::function<void ()> &)",
            "message": "Could not solve for environment specs\\n    The following package could not be installed\\n    └─ r-omicwas =* * does not exist (perhaps a typo or a missing channel).",
            "source": "libmamba"
        },
        {
            "level": "critical",
            "location": "/opt/conda-bld/micromamba_1797879672702/work/mamba/micromamba/src/main.cpp:349:9 int main(int, char **)",
            "message": "Could not solve for environment specs",
            "source": "libmamba"
        }
    ],
    "solver_problems": [
        "unsupported request"
    ],
    "success": false
}
`
