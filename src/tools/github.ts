import { getGithubToken } from "../auth.js";
import {
    searchReposArgs,
    listOpenIssuesArgs,
    searchIssuesArgs,
    getRepoFileArgs,
} from "./validation.js";


type GitHubLabel = string | { name?: string };

interface GitHubRepoSearchResponse {
    total_count: number;
    incomplete_results: boolean;
    items: Array<{
        full_name: string;
        description: string | null;
        stargazers_count: number;
        open_issues_count: number;
        language: string | null;
        updated_at: string;
        archived: boolean;
        disabled?: boolean;
    }>;
}

interface GitHubRepo {
    archived: boolean;
    disabled?: boolean;
}


interface GitHubIssue {
    number: number;
    title: string;
    body: string | null;
    labels: GitHubLabel[];
    comments: number;
    updated_at: string;
    state: "open" | "closed";
    /** Present when the "issue" is actually a pull request. */
    pull_request?: { url: string };
}

interface GitHubIssueSearchResponse {
    total_count: number;
    incomplete_results: boolean;
    items: GitHubIssue[];
}

interface GitHubContentFile {
    type: string;
    encoding?: string;
    content?: string;
    name: string;
    path: string;
    size: number;
}


const GITHUB_API = "https://api.github.com";



async function makeGithubFetch(endpoint: string): Promise<Response> {
    let headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": "github-triage-agent"
    };

    try {
        const token = await getGithubToken();
        if (token) headers["Authorization"] = `Bearer ${token}`
    } catch (error) {
        // Falls back to unauthenticated public API calls if no token present
        console.log("No token present", error);
    }

    return fetch(`${GITHUB_API}${endpoint}`, { headers });
};

// Function to search and retrieve repos (excluding archived/read-only repos)
export async function searchRepos(rawArgs: unknown): Promise<string> {
    const { query, sort, limit } = searchReposArgs.parse(rawArgs);
    const cleanedQuery = query
        .replace(/(?:^|\s)[+-]?archived:(?:true|false)\b/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
    const q = `${cleanedQuery ? `${cleanedQuery} ` : ""}archived:false`;
    const url = `/search/repositories?q=${encodeURIComponent(q)}&sort=${sort}&order=desc&per_page=${limit}`;

    const res = await makeGithubFetch(url);
    if (!res.ok) return `Error searching repos: GitHub returned ${res.status} ${res.statusText}`;

    const data = (await res.json()) as GitHubRepoSearchResponse;
    const repos = (data.items ?? [])
        .filter((r) => !r.archived && !r.disabled)
        .map((r) => ({
            full_name: r.full_name,
            description: r.description,
            stars: r.stargazers_count,
            open_issues: r.open_issues_count,
            language: r.language,
            updated_at: r.updated_at
        }));

    return JSON.stringify(repos, null, 2);
}

export type IssueVerificationResult =
    | { ok: true }
    | { ok: false; reason: string };

// Verifies via GitHub REST API that the repo is active (not archived/read-only)
// and that the target number is a currently open issue (not a PR or closed).
export async function verifyOpenIssue(
    owner: string,
    repo: string,
    issueNumber: number
): Promise<IssueVerificationResult> {
    const encodedOwner = encodeURIComponent(owner);
    const encodedRepo = encodeURIComponent(repo);

    const [repoRes, issueRes] = await Promise.all([
        makeGithubFetch(`/repos/${encodedOwner}/${encodedRepo}`),
        makeGithubFetch(`/repos/${encodedOwner}/${encodedRepo}/issues/${issueNumber}`),
    ]);

    if (repoRes.status === 404) {
        return { ok: false, reason: "repository not found (404)" };
    }
    if (!repoRes.ok) {
        return { ok: false, reason: `GitHub repo API returned ${repoRes.status}` };
    }

    const repoData = (await repoRes.json()) as GitHubRepo;
    if (repoData.archived) {
        return { ok: false, reason: "repository is archived (read-only)" };
    }
    if (repoData.disabled) {
        return { ok: false, reason: "repository is disabled" };
    }

    if (issueRes.status === 404) {
        return { ok: false, reason: "issue not found (404)" };
    }
    if (!issueRes.ok) {
        return { ok: false, reason: `GitHub API returned ${issueRes.status}` };
    }

    const data = (await issueRes.json()) as GitHubIssue;
    if (data.pull_request) {
        return { ok: false, reason: "is a pull request, not an issue" };
    }
    if (data.state !== "open") {
        return { ok: false, reason: `issue is ${data.state}, not open` };
    }

    return { ok: true };
}

export async function listOpenIssues(rawArgs: unknown): Promise<string> {
    const { owner, repo, limit } = listOpenIssuesArgs.parse(rawArgs);
    // Fetch extra items because GitHub's /issues endpoint counts PRs toward per_page before filtering.
    const perPage = Math.min(limit * 3, 100);
    const url = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=open&sort=updated&direction=desc&per_page=${perPage}`;

    const res = await makeGithubFetch(url);
    if (res.status === 404) return `Error: Repo "${owner}/${repo}" not found.`;
    if (!res.ok) return `Error fetching issues: GitHub returned ${res.status}`;

    const issues = (await res.json()) as GitHubIssue[];
    const onlyIssues = issues
        .filter((i) => !i.pull_request && i.state === "open")
        .slice(0, limit);

    return JSON.stringify(
        onlyIssues.map((i) => ({
            number: i.number,
            title: i.title,
            labels: (i.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)),
            comments: i.comments,
            updated_at: i.updated_at,
        })),
        null,
        2
    )
};

export async function searchIssues(rawArgs: unknown): Promise<string> {
    const { owner, repo, query, limit } = searchIssuesArgs.parse(rawArgs);
    const cleanedQuery = query
        .replace(/(?:^|\s)[+-]?(?:(?:is|type):(?:pr|issue|open|closed)|state:(?:open|closed))\b/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
    const q = `repo:${owner}/${repo} is:issue is:open${cleanedQuery ? ` ${cleanedQuery}` : ""}`;
    const url = `/search/issues?q=${encodeURIComponent(q)}&per_page=${limit}`;

    const res = await makeGithubFetch(url);
    if (!res.ok) return `Error searching issues: GitHub returned ${res.status}`;

    const data = (await res.json()) as GitHubIssueSearchResponse;
    const issues = (data.items ?? [])
        .filter((i) => !i.pull_request && i.state === "open")
        .map((i) => ({
            number: i.number,
            title: i.title,
            body: i.body ? i.body.slice(0, 300) + "..." : "(no body)",
            labels: (i.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)),
            state: i.state,
        }));

    return JSON.stringify(issues, null, 2);
};

export async function getRepoFile(rawArgs: unknown): Promise<string> {
    const { owner, repo, path } = getRepoFileArgs.parse(rawArgs);
    const url = `/repos/${owner}/${repo}/contents/${path}`;

    const res = await makeGithubFetch(url);
    if (res.status === 404) return `Error: File "${path}" not found in ${owner}/${repo}.`;
    if (!res.ok) return `Error fetching file: GitHub returned ${res.status}`;

    const data = (await res.json()) as GitHubContentFile;
    if (data.encoding === "base64" && data.content) {
        const content = Buffer.from(data.content, "base64").toString("utf-8");
        return content.length > 4000 ? content.slice(0, 4000) + "\n\n[...Truncated" : content;
    }

    return `Error: File "${path}" is binary or cannot be text decoded.`
};