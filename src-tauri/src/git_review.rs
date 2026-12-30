//! What a code review can cover besides the uncommitted changes: a whole
//! branch, or one commit. Read-only — neither the index nor the files on disk
//! are touched.
//!
//! - **Branch**: from where this checkout left the base branch to the files on
//!   disk, uncommitted and untracked work included. Reviewers read the files on
//!   disk, so the diff has to describe those same files.
//! - **Commit**: the commit against its first parent, so a merge shows what it
//!   brought in and the first commit shows everything as added.

use crate::git::{
    current_branch_name, default_base_branch, image_data_url, open_repo, tree_blob_bytes,
    worktree_image_bytes, GitImageDiff, DIFF_TRUNCATED_MARKER, MAX_DIFF_PATCH_BYTES,
};
use git2::{BranchType, Delta, Diff, DiffDelta, DiffFindOptions, DiffOptions, ErrorCode, Patch, Repository, Tree};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ReviewScope {
    /// `base` is a name from `git_branches`: `main`, `origin/main`.
    Branch { base: String },
    Commit { sha: String },
}

/// Reasons the app turns into its own text; anything else is libgit2's.
const NO_COMMITS: &str = "NO_COMMITS";
const UNKNOWN_BASE: &str = "UNKNOWN_BASE";
const UNKNOWN_COMMIT: &str = "UNKNOWN_COMMIT";
const NO_MERGE_BASE: &str = "NO_MERGE_BASE";

/// A larger file is listed without its lines: nobody reviews a build artifact
/// line by line, and diffing one takes seconds.
const MAX_BLOB_BYTES: i64 = 4 * 1024 * 1024;
/// More than a reviewer's prompt takes from one file, whatever the encoding.
const MAX_FILE_PATCH_BYTES: usize = 160 * 1024;
/// All patches of one answer. Later files come without theirs.
const MAX_PATCHES_BYTES: usize = 2 * 1024 * 1024;

const MAX_COMMITS: usize = 100;
/// How far back a search looks.
const MAX_SEARCHED_COMMITS: usize = 5_000;

fn text(error: git2::Error) -> String {
    error.to_string()
}

fn head_commit(repo: &Repository) -> Result<git2::Commit<'_>, String> {
    repo.head()
        .and_then(|head| head.peel_to_commit())
        .map_err(|_| NO_COMMITS.to_string())
}

fn branch_commit<'r>(repo: &'r Repository, name: &str) -> Result<git2::Commit<'r>, String> {
    [BranchType::Local, BranchType::Remote]
        .into_iter()
        .find_map(|kind| repo.find_branch(name, kind).ok())
        .and_then(|branch| branch.get().peel_to_commit().ok())
        .ok_or_else(|| UNKNOWN_BASE.to_string())
}

fn commit_of<'r>(repo: &'r Repository, sha: &str) -> Result<git2::Commit<'r>, String> {
    git2::Oid::from_str(sha)
        .and_then(|oid| repo.find_commit(oid))
        .map_err(|_| UNKNOWN_COMMIT.to_string())
}

/// The state the scope's changes start from. `None`: nothing, for a first commit.
fn old_tree<'r>(repo: &'r Repository, scope: &ReviewScope) -> Result<Option<Tree<'r>>, String> {
    match scope {
        ReviewScope::Branch { base } => {
            let head = head_commit(repo)?.id();
            let base = branch_commit(repo, base)?.id();
            let fork = repo.merge_base(head, base).map_err(|error| match error.code() {
                ErrorCode::NotFound => NO_MERGE_BASE.to_string(),
                _ => text(error),
            })?;
            repo.find_commit(fork).and_then(|commit| commit.tree()).map(Some).map_err(text)
        }
        ReviewScope::Commit { sha } => {
            let commit = commit_of(repo, sha)?;
            if commit.parent_count() == 0 {
                return Ok(None);
            }
            commit.parent(0).and_then(|parent| parent.tree()).map(Some).map_err(text)
        }
    }
}

fn scope_diff<'r>(repo: &'r Repository, scope: &ReviewScope) -> Result<Diff<'r>, String> {
    let old = old_tree(repo, scope)?;
    let mut opts = DiffOptions::new();
    opts.max_size(MAX_BLOB_BYTES);
    let mut diff = match scope {
        ReviewScope::Branch { .. } => {
            opts.include_untracked(true)
                .recurse_untracked_dirs(true)
                .show_untracked_content(true);
            repo.diff_tree_to_workdir_with_index(old.as_ref(), Some(&mut opts))
        }
        ReviewScope::Commit { sha } => {
            let new = commit_of(repo, sha)?.tree().map_err(text)?;
            repo.diff_tree_to_tree(old.as_ref(), Some(&new), Some(&mut opts))
        }
    }
    .map_err(text)?;
    // Without it a moved file reads as one deleted and one brand new.
    let mut find = DiffFindOptions::new();
    find.renames(true).for_untracked(true);
    diff.find_similar(Some(&mut find)).map_err(text)?;
    Ok(diff)
}

/// Repository-relative path of a change; the new one when it was renamed.
fn delta_path(delta: &DiffDelta<'_>) -> Option<String> {
    delta
        .new_file()
        .path()
        .or_else(|| delta.old_file().path())
        .map(|path| path.to_string_lossy().replace('\\', "/"))
}

/// Changed on the branch and changed back since: listed by libgit2, but there
/// is nothing to look at.
fn is_untouched(delta: &DiffDelta<'_>, patch: &Patch<'_>) -> bool {
    delta.status() == Delta::Modified
        && patch.num_hunks() == 0
        && !patch.delta().flags().is_binary()
        && delta.old_file().mode() == delta.new_file().mode()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeFile {
    /// Repository-relative; the new name of a renamed file.
    pub path: String,
    /// Added plus removed lines; 0 when the patch was not loaded.
    pub changed_lines: usize,
    /// `None`: too large to pass on.
    pub patch: Option<String>,
}

fn git_scope_changes_blocking(path: &str, scope: &ReviewScope) -> Result<Vec<ScopeFile>, String> {
    let repo = open_repo(path)?;
    let diff = scope_diff(&repo, scope)?;
    let mut files = Vec::new();
    let mut sent = 0;
    for (index, delta) in diff.deltas().enumerate() {
        let Some(path) = delta_path(&delta) else { continue };
        let mut file = ScopeFile { path, changed_lines: 0, patch: None };
        if sent < MAX_PATCHES_BYTES {
            let Some(mut patch) = Patch::from_diff(&diff, index).map_err(text)? else { continue };
            if is_untouched(&delta, &patch) {
                continue;
            }
            let (_, added, removed) = patch.line_stats().map_err(text)?;
            file.changed_lines = added + removed;
            if patch.size(true, true, true) <= MAX_FILE_PATCH_BYTES {
                let bytes = patch.to_buf().map_err(text)?;
                sent += bytes.len();
                file.patch = Some(String::from_utf8_lossy(&bytes).into_owned());
            }
        }
        files.push(file);
    }
    Ok(files)
}

/// Every file a scope changed, with its patch.
#[tauri::command]
pub async fn git_scope_changes(path: String, scope: ReviewScope) -> Result<Vec<ScopeFile>, String> {
    tauri::async_runtime::spawn_blocking(move || git_scope_changes_blocking(&path, &scope))
        .await
        .map_err(|e| e.to_string())?
}

fn find_delta<'d>(diff: &'d Diff<'_>, file: &str) -> Option<(usize, DiffDelta<'d>)> {
    diff.deltas().enumerate().find(|(_, delta)| delta_path(delta).as_deref() == Some(file))
}

fn git_scope_diff_blocking(path: &str, scope: &ReviewScope, file: &str) -> Result<String, String> {
    let repo = open_repo(path)?;
    let diff = scope_diff(&repo, scope)?;
    let Some((index, _)) = find_delta(&diff, file) else { return Ok(String::new()) };
    let Some(mut patch) = Patch::from_diff(&diff, index).map_err(text)? else {
        return Ok(String::new());
    };
    let bytes = patch.to_buf().map_err(text)?;
    if bytes.len() <= MAX_DIFF_PATCH_BYTES {
        return Ok(String::from_utf8_lossy(&bytes).into_owned());
    }
    // Whole lines only: a cut one would show as something the change contains.
    let end = bytes[..MAX_DIFF_PATCH_BYTES].iter().rposition(|byte| *byte == b'\n').map_or(0, |at| at + 1);
    Ok(String::from_utf8_lossy(&bytes[..end]).into_owned() + DIFF_TRUNCATED_MARKER)
}

/// One file's patch within a scope; empty when the scope left it alone.
#[tauri::command]
pub async fn git_scope_diff(path: String, scope: ReviewScope, file: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git_scope_diff_blocking(&path, &scope, &file))
        .await
        .map_err(|e| e.to_string())?
}

fn git_scope_images_blocking(path: &str, scope: &ReviewScope, file: &str) -> Result<GitImageDiff, String> {
    if !crate::files::is_image(std::path::Path::new(file)) {
        return Err(format!("not an image file: {file}"));
    }
    let repo = open_repo(path)?;
    let old_name = find_delta(&scope_diff(&repo, scope)?, file)
        .and_then(|(_, delta)| delta.old_file().path().map(|path| path.to_string_lossy().into_owned()))
        .unwrap_or_else(|| file.to_string());
    let old = match old_tree(&repo, scope)? {
        Some(tree) => tree_blob_bytes(&repo, &tree, &old_name)?,
        None => None,
    };
    let new = match scope {
        ReviewScope::Branch { .. } => worktree_image_bytes(&repo, file)?,
        ReviewScope::Commit { sha } => {
            tree_blob_bytes(&repo, &commit_of(&repo, sha)?.tree().map_err(text)?, file)?
        }
    };
    Ok(GitImageDiff {
        old: old.map(|bytes| image_data_url(&old_name, &bytes)),
        new: new.map(|bytes| image_data_url(file, &bytes)),
    })
}

/// Both versions of an image within a scope.
#[tauri::command]
pub async fn git_scope_images(path: String, scope: ReviewScope, file: String) -> Result<GitImageDiff, String> {
    tauri::async_runtime::spawn_blocking(move || git_scope_images_blocking(&path, &scope, &file))
        .await
        .map_err(|e| e.to_string())?
}

/// Origin's default branch as last fetched, else a local `main` / `master`.
/// On the default branch itself that still finds the commits not pushed yet.
fn git_review_base_blocking(path: &str) -> Result<Option<String>, String> {
    let repo = open_repo(path)?;
    let remote = default_base_branch(&repo)
        .map(|name| format!("origin/{name}"))
        .filter(|name| repo.find_branch(name, BranchType::Remote).is_ok());
    if remote.is_some() {
        return Ok(remote);
    }
    let current = current_branch_name(&repo).ok();
    Ok(["main", "master"]
        .into_iter()
        .find(|name| current.as_deref() != Some(name) && repo.find_branch(name, BranchType::Local).is_ok())
        .map(str::to_string))
}

/// The branch a review compares with until the user picks another.
#[tauri::command]
pub async fn git_review_base(path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || git_review_base_blocking(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitInfo {
    pub sha: String,
    pub subject: String,
    pub author: String,
    /// Epoch milliseconds.
    pub time: i64,
}

fn git_commits_blocking(path: &str, query: &str) -> Result<Vec<CommitInfo>, String> {
    let repo = open_repo(path)?;
    if head_commit(&repo).is_err() {
        return Ok(Vec::new());
    }
    let query = query.trim().to_lowercase();
    // libgit2's default order is git log's, and the only one that does not
    // read the whole history before the first commit comes out.
    let mut walk = repo.revwalk().map_err(text)?;
    walk.push_head().map_err(text)?;
    let mut commits = Vec::new();
    for oid in walk.take(if query.is_empty() { MAX_COMMITS } else { MAX_SEARCHED_COMMITS }) {
        // Partial clones end in objects that were never fetched.
        let Ok(commit) = oid.and_then(|oid| repo.find_commit(oid)) else { break };
        let sha = commit.id().to_string();
        let subject = String::from_utf8_lossy(commit.summary_bytes().unwrap_or_default()).into_owned();
        let author = String::from_utf8_lossy(commit.author().name_bytes()).into_owned();
        if sha.starts_with(&query) || subject.to_lowercase().contains(&query) || author.to_lowercase().contains(&query) {
            commits.push(CommitInfo { sha, subject, author, time: commit.time().seconds() * 1000 });
            if commits.len() == MAX_COMMITS {
                break;
            }
        }
    }
    Ok(commits)
}

/// The checkout's newest commits, or those whose subject, author or hash match.
#[tauri::command]
pub async fn git_commits(path: String, query: String) -> Result<Vec<CommitInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || git_commits_blocking(&path, &query))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("ccgui-review-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &str {
            self.0.to_str().unwrap()
        }

        fn write(&self, file: &str, content: impl AsRef<[u8]>) {
            let target = self.0.join(file);
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(target, content).unwrap();
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn init(scratch: &Scratch) -> Repository {
        let mut options = git2::RepositoryInitOptions::new();
        options.initial_head("main");
        let repo = Repository::init_opts(&scratch.0, &options).unwrap();
        // The developer's own settings must not change what is compared.
        repo.config().unwrap().set_bool("core.autocrlf", false).unwrap();
        repo
    }

    /// Commit everything on disk, deletions included.
    fn commit(repo: &Repository, message: &str) -> String {
        let mut index = repo.index().unwrap();
        index.add_all(["*"], git2::IndexAddOption::DEFAULT, None).unwrap();
        index.update_all(["*"], None).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let author = git2::Signature::now("Ada", "ada@example.com").unwrap();
        let parent = repo.head().ok().and_then(|head| head.peel_to_commit().ok());
        let parents: Vec<_> = parent.iter().collect();
        repo.commit(Some("HEAD"), &author, &author, message, &tree, &parents).unwrap().to_string()
    }

    fn switch_to_new(repo: &Repository, branch: &str) {
        let head = repo.head().unwrap().peel_to_commit().unwrap();
        repo.branch(branch, &head, false).unwrap();
        repo.set_head(&format!("refs/heads/{branch}")).unwrap();
    }

    fn switch_to(repo: &Repository, branch: &str) {
        repo.set_head(&format!("refs/heads/{branch}")).unwrap();
        repo.checkout_head(Some(git2::build::CheckoutBuilder::new().force().remove_untracked(true))).unwrap();
    }

    fn branch(base: &str) -> ReviewScope {
        ReviewScope::Branch { base: base.to_string() }
    }

    fn one_commit(sha: &str) -> ReviewScope {
        ReviewScope::Commit { sha: sha.to_string() }
    }

    fn changes(scratch: &Scratch, scope: &ReviewScope) -> Vec<ScopeFile> {
        git_scope_changes_blocking(scratch.path(), scope).unwrap()
    }

    fn names(files: &[ScopeFile]) -> Vec<&str> {
        files.iter().map(|file| file.path.as_str()).collect()
    }

    #[test]
    fn scopes_are_read_the_way_the_app_sends_them() {
        let scope = |json: &str| serde_json::from_str::<ReviewScope>(json);
        assert!(matches!(scope(r#"{"kind":"branch","base":"origin/main"}"#), Ok(ReviewScope::Branch { base }) if base == "origin/main"));
        // The subject is only there for the app's own labels.
        assert!(matches!(scope(r#"{"kind":"commit","sha":"abc","subject":"Fix"}"#), Ok(ReviewScope::Commit { sha }) if sha == "abc"));
        assert!(scope(r#"{"kind":"uncommitted"}"#).is_err());
    }

    #[test]
    fn a_branch_covers_its_commits_and_the_work_not_committed_yet() {
        let scratch = Scratch::new();
        let repo = init(&scratch);
        scratch.write("shared.txt", "one\n");
        scratch.write("gone.txt", "bye\n");
        commit(&repo, "start");
        switch_to_new(&repo, "feature");
        scratch.write("committed.txt", "a\nb\n");
        commit(&repo, "on the branch");
        // The base moves on after the branch left it: not this branch's change.
        switch_to(&repo, "main");
        scratch.write("only-on-main.txt", "later\n");
        commit(&repo, "on main");
        switch_to(&repo, "feature");
        scratch.write("shared.txt", "one\ntwo\n");
        scratch.write("untracked/new.txt", "new\n");
        std::fs::remove_file(scratch.0.join("gone.txt")).unwrap();
        scratch.write("staged.txt", "s\n");
        repo.index().unwrap().add_path(Path::new("staged.txt")).unwrap();

        let files = changes(&scratch, &branch("main"));
        assert_eq!(names(&files), ["committed.txt", "gone.txt", "shared.txt", "staged.txt", "untracked/new.txt"]);
        let patch = |name: &str| files.iter().find(|file| file.path == name).unwrap().patch.clone().unwrap();
        assert!(patch("shared.txt").contains("--- a/shared.txt\n+++ b/shared.txt\n@@ -1 +1,2 @@\n one\n+two\n"), "{}", patch("shared.txt"));
        assert!(patch("untracked/new.txt").contains("+++ b/untracked/new.txt\n"));
        assert!(patch("untracked/new.txt").contains("+new\n"));
        assert!(patch("gone.txt").contains("-bye\n"));
        assert_eq!(files.iter().map(|file| file.changed_lines).collect::<Vec<_>>(), [2, 1, 1, 1, 1]);
        assert_eq!(git_scope_diff_blocking(scratch.path(), &branch("main"), "shared.txt").unwrap(), patch("shared.txt"));
        assert_eq!(git_scope_diff_blocking(scratch.path(), &branch("main"), "only-on-main.txt").unwrap(), "");
    }

    #[test]
    fn work_undone_since_is_not_part_of_the_branch() {
        let scratch = Scratch::new();
        let repo = init(&scratch);
        scratch.write("a.txt", "one\n");
        scratch.write("b.txt", "one\n");
        commit(&repo, "start");
        switch_to_new(&repo, "feature");
        scratch.write("a.txt", "two\n");
        scratch.write("b.txt", "two\n");
        commit(&repo, "change both");
        scratch.write("a.txt", "one\n");
        assert_eq!(names(&changes(&scratch, &branch("main"))), ["b.txt"]);
    }

    #[test]
    fn a_commit_is_compared_with_its_first_parent() {
        let scratch = Scratch::new();
        let repo = init(&scratch);
        scratch.write("a.txt", "one\n");
        let first = commit(&repo, "start");
        scratch.write("a.txt", "one\ntwo\n");
        let second = commit(&repo, "second");
        scratch.write("a.txt", "one\ntwo\nthree\n");
        commit(&repo, "third");
        scratch.write("a.txt", "not committed\n");

        let files = changes(&scratch, &one_commit(&second));
        assert_eq!(names(&files), ["a.txt"]);
        let patch = files[0].patch.as_deref().unwrap();
        assert!(patch.contains("+two\n") && !patch.contains("three") && !patch.contains("not committed"), "{patch}");
        // The first commit has nothing before it: all of it is new.
        let files = changes(&scratch, &one_commit(&first));
        assert!(files[0].patch.as_deref().unwrap().contains("+one\n"));

        // A merge shows what it brought in.
        let side = repo.find_commit(git2::Oid::from_str(&first).unwrap()).unwrap();
        repo.branch("side", &side, false).unwrap();
        switch_to(&repo, "side");
        scratch.write("side.txt", "from the side\n");
        let on_side = commit(&repo, "side work");
        switch_to(&repo, "main");
        scratch.write("side.txt", "from the side\n");
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("side.txt")).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let author = git2::Signature::now("Ada", "ada@example.com").unwrap();
        let ours = repo.head().unwrap().peel_to_commit().unwrap();
        let theirs = repo.find_commit(git2::Oid::from_str(&on_side).unwrap()).unwrap();
        let merge = repo.commit(Some("HEAD"), &author, &author, "merge", &tree, &[&ours, &theirs]).unwrap();
        assert_eq!(names(&changes(&scratch, &one_commit(&merge.to_string()))), ["side.txt"]);
    }

    #[test]
    fn a_moved_file_is_one_change() {
        let scratch = Scratch::new();
        let repo = init(&scratch);
        let body: String = (0..40).map(|line| format!("line {line}\n")).collect();
        scratch.write("old.txt", &body);
        commit(&repo, "start");
        switch_to_new(&repo, "feature");
        std::fs::remove_file(scratch.0.join("old.txt")).unwrap();
        scratch.write("new.txt", body.replace("line 7\n", "line seven\n"));
        let expect = |files: Vec<ScopeFile>| {
            assert_eq!(names(&files), ["new.txt"]);
            let patch = files[0].patch.clone().unwrap();
            assert!(patch.contains("rename from old.txt") && patch.contains("+line seven\n"), "{patch}");
            assert_eq!(files[0].changed_lines, 2);
        };
        // Not even added to git yet, then committed.
        expect(changes(&scratch, &branch("main")));
        let sha = commit(&repo, "move it");
        expect(changes(&scratch, &branch("main")));
        expect(changes(&scratch, &one_commit(&sha)));
    }

    #[test]
    fn files_too_large_to_review_are_listed_without_their_lines() {
        let scratch = Scratch::new();
        let repo = init(&scratch);
        scratch.write("a.txt", "one\n");
        commit(&repo, "start");
        switch_to_new(&repo, "feature");
        scratch.write("big.txt", "0123456789abcdef\n".repeat(20_000));
        scratch.write("huge.txt", "x\n".repeat(MAX_BLOB_BYTES as usize / 2 + 1));
        scratch.write("logo.png", b"\x89PNG\0\0");
        scratch.write("small.txt", "s\n");
        let files = changes(&scratch, &branch("main"));
        assert_eq!(names(&files), ["big.txt", "huge.txt", "logo.png", "small.txt"]);
        assert!(files[0].patch.is_none());
        assert_eq!(files[0].changed_lines, 20_000);
        for file in &files[1..3] {
            let patch = file.patch.as_deref().unwrap_or_default();
            assert!(patch.len() < 1_000 && !patch.contains("+x\n"), "{}: {patch}", file.path);
        }
        assert!(files[3].patch.as_deref().unwrap().contains("+s\n"));
    }

    #[test]
    fn a_long_patch_shown_on_its_own_ends_with_a_note() {
        let scratch = Scratch::new();
        let repo = init(&scratch);
        scratch.write("a.txt", "one\n");
        commit(&repo, "start");
        switch_to_new(&repo, "feature");
        scratch.write("long.txt", "0123456789abcdef\n".repeat(180_000));
        let patch = git_scope_diff_blocking(scratch.path(), &branch("main"), "long.txt").unwrap();
        assert!(patch.len() <= MAX_DIFF_PATCH_BYTES + DIFF_TRUNCATED_MARKER.len());
        assert!(patch.ends_with(&format!("+0123456789abcdef\n{DIFF_TRUNCATED_MARKER}")), "{}", &patch[patch.len() - 120..]);
    }

    #[test]
    fn images_come_as_the_scopes_two_versions() {
        let scratch = Scratch::new();
        let repo = init(&scratch);
        scratch.write("logo.png", b"old\0image");
        commit(&repo, "start");
        switch_to_new(&repo, "feature");
        scratch.write("logo.png", b"new\0image");
        let sha = commit(&repo, "new logo");
        scratch.write("logo.png", b"latest\0image");
        let sides = |scope: &ReviewScope| {
            let images = git_scope_images_blocking(scratch.path(), scope, "logo.png").unwrap();
            (images.old, images.new)
        };
        let url = |bytes: &[u8]| Some(image_data_url("logo.png", bytes));
        assert_eq!(sides(&branch("main")), (url(b"old\0image"), url(b"latest\0image")));
        assert_eq!(sides(&one_commit(&sha)), (url(b"old\0image"), url(b"new\0image")));
        assert!(git_scope_images_blocking(scratch.path(), &branch("main"), "a.txt").is_err());
    }

    #[test]
    fn scopes_that_cannot_be_compared_say_why() {
        let scratch = Scratch::new();
        let repo = init(&scratch);
        let error = |scope: &ReviewScope| git_scope_changes_blocking(scratch.path(), scope).unwrap_err();
        assert_eq!(error(&branch("main")), NO_COMMITS);
        scratch.write("a.txt", "one\n");
        commit(&repo, "start");
        assert_eq!(error(&branch("nowhere")), UNKNOWN_BASE);
        assert_eq!(error(&one_commit("not a hash")), UNKNOWN_COMMIT);
        assert_eq!(error(&one_commit(&"0".repeat(40))), UNKNOWN_COMMIT);
        // A branch that shares no history with this one.
        let author = git2::Signature::now("Ada", "ada@example.com").unwrap();
        let tree = repo.head().unwrap().peel_to_tree().unwrap();
        repo.commit(Some("refs/heads/unrelated"), &author, &author, "unrelated", &tree, &[]).unwrap();
        assert_eq!(error(&branch("unrelated")), NO_MERGE_BASE);
    }

    #[test]
    fn a_detached_checkout_can_be_compared() {
        let scratch = Scratch::new();
        let repo = init(&scratch);
        scratch.write("a.txt", "one\n");
        commit(&repo, "start");
        switch_to_new(&repo, "feature");
        scratch.write("b.txt", "two\n");
        let sha = commit(&repo, "more");
        repo.set_head_detached(git2::Oid::from_str(&sha).unwrap()).unwrap();
        assert_eq!(names(&changes(&scratch, &branch("main"))), ["b.txt"]);
        assert_eq!(git_commits_blocking(scratch.path(), "").unwrap().len(), 2);
    }

    #[test]
    fn the_base_defaults_to_what_origin_uses() {
        let scratch = Scratch::new();
        let repo = init(&scratch);
        let base = || git_review_base_blocking(scratch.path()).unwrap();
        assert_eq!(base(), None);
        scratch.write("a.txt", "one\n");
        let sha = commit(&repo, "start");
        // On main without a remote there is nothing to compare main with.
        assert_eq!(base(), None);
        switch_to_new(&repo, "feature");
        assert_eq!(base().as_deref(), Some("main"));
        let oid = git2::Oid::from_str(&sha).unwrap();
        repo.reference_symbolic("refs/remotes/origin/HEAD", "refs/remotes/origin/develop", true, "").unwrap();
        // The remote's default branch is gone: do not offer it.
        assert_eq!(base().as_deref(), Some("main"));
        repo.reference("refs/remotes/origin/develop", oid, true, "").unwrap();
        assert_eq!(base().as_deref(), Some("origin/develop"));

        // Not pushed yet: main against origin's copy of it.
        switch_to(&repo, "main");
        scratch.write("b.txt", "two\n");
        commit(&repo, "not pushed");
        assert_eq!(names(&changes(&scratch, &branch("origin/develop"))), ["b.txt"]);
    }

    #[test]
    fn commits_are_listed_newest_first_and_can_be_searched() {
        let scratch = Scratch::new();
        let repo = init(&scratch);
        assert!(git_commits_blocking(scratch.path(), "").unwrap().is_empty());
        for (index, message) in ["Start\n\nwith a body", "修复登录", "Add LOGIN page", "Tidy up"].iter().enumerate() {
            scratch.write("a.txt", format!("{index}\n"));
            commit(&repo, message);
        }
        let subjects = |query: &str| -> Vec<String> {
            git_commits_blocking(scratch.path(), query).unwrap().into_iter().map(|commit| commit.subject).collect()
        };
        let mut all = subjects("");
        // Same second, so only the ends are certain.
        assert_eq!(all.first().map(String::as_str), Some("Tidy up"));
        all.sort();
        assert_eq!(all, ["Add LOGIN page", "Start", "Tidy up", "修复登录"]);
        assert_eq!(subjects(" login "), ["Add LOGIN page"]);
        assert_eq!(subjects("登录"), ["修复登录"]);
        assert_eq!(subjects("ada").len(), 4);
        let newest = &git_commits_blocking(scratch.path(), "").unwrap()[0];
        assert_eq!(subjects(&newest.sha[..8].to_uppercase()), ["Tidy up"]);
        assert_eq!(newest.author, "Ada");
        assert!(newest.time > 1_700_000_000_000);
        assert!(subjects("no such thing").is_empty());
    }

    #[test]
    fn a_folder_inside_the_repository_reports_the_same_changes() {
        let scratch = Scratch::new();
        let repo = init(&scratch);
        scratch.write("app/a.txt", "one\n");
        commit(&repo, "start");
        switch_to_new(&repo, "feature");
        scratch.write("app/a.txt", "two\n");
        scratch.write("other/b.txt", "two\n");
        let inside = scratch.0.join("app");
        let files = git_scope_changes_blocking(inside.to_str().unwrap(), &branch("main")).unwrap();
        // Repository paths: the caller keeps those inside its workspace.
        assert_eq!(names(&files), ["app/a.txt", "other/b.txt"]);
    }
}
