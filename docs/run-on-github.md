# Ordewell in a GitHub issue

Write a goal in an issue of your repository. Ordewell answers with a plan. You
answer `run`, and get a branch and a filled-in pull request. It works in GitHub's
own app on a phone, needs no computer of yours and no AI account, and runs on
GitHub's machines, in your repository.

## On a phone or at a computer

[ordewell.ai/github](https://ordewell.ai/github) fills everything in for you. Enter
your repository, choose **Add to GitHub** and save the file, once per repository. Then
choose **Write a goal**. The rest happens in the issue, in GitHub's app or a browser.

At a computer, the [GitHub CLI](https://cli.github.com) can write the issue and the answers too:

```bash
gh issue create --title "Ordewell: add a dark mode" --body ""
gh issue comment 12 --body "run"
```

The work goes on with your computer closed. If you want to watch each task and answer
while it runs, use Ordewell on your computer instead.

## Add it to a repository

Save this as `.github/workflows/ordewell.yml` on the default branch. `COMMIT` is
the full commit of a released version.

```yaml
name: Ordewell
on:
  issues:
    types: [opened]
  issue_comment:
    types: [created]
jobs:
  ordewell:
    uses: ordewell/ordewell/.github/workflows/run-on-github.yml@COMMIT
    permissions:
      actions: read
      contents: write
      issues: write
    with:
      model: ${{ vars.ORDEWELL_MODEL }}
    secrets:
      key: ${{ secrets.ORDEWELL_KEY }}
```

Nothing updates by itself: a newer version is a newer commit in this file. To take
Ordewell away, delete the file.

## The words

| You write | What happens |
| --- | --- |
| `Ordewell: add a dark mode` as an issue's title, at the start of its text, or as a comment | A plan, or a question |
| `Ordewell: by letters, not words` | Answers the question, or changes the plan |
| `run` | Runs the plan shown last |
| `stop` | Ends what is running |

`Ordewell:` with its colon has to come first, and `run` or `stop` has to be the whole
comment. Any other comment starts nothing. Editing a comment starts nothing either:
write a new one.

- Ordewell keeps one comment for each plan and turns it from *Making a plan* into
  the plan, the state of the run and its result. It names you when it is your
  turn, which is when GitHub notifies you.
- A goal in a comment brings the issue's own text along if you wrote the issue.
  Nobody else's words are given to the agents, and quoted lines are left out.
- After a run that failed, was stopped or met a limit, `run` starts the same plan
  from the beginning. After one that is done, `Ordewell:` starts a new goal, from the
  default branch as it is then.
- Nobody can answer while a run works. The planner decides what comes up, and the
  result lists it under *Decided without you*.

## Who can use it

Only a person who may write to the repository at that moment, which is asked of
GitHub for every order. Comments of anyone else, of bots and on pull requests
start nothing.

`run` starts exactly the plan that was shown. It is refused when that plan or its
comment changed, or when the default branch moved on: ask for the plan again. The
result is not published when you edit or delete your `run` while it works.

## What it costs, and where your code goes

- **Model.** Without a key it uses `opencode/deepseek-v4.1-flash-free`, a free model
  that OpenCode offers for a limited time. The goal and the code the agents read go to
  OpenCode and to the model's provider. By OpenCode's documentation the provider keeps
  nothing and trains on nothing. By OpenCode's terms, OpenCode itself may use what
  an unpaid account sends to improve its services. The free model has a limit that
  OpenCode does not publish; when it is used up, the comment says so, and until when if
  that is known.
- **Your own key.** Under *Settings > Secrets and variables > Actions*, add a secret
  `ORDEWELL_KEY` and a variable `ORDEWELL_MODEL`, such as
  `openrouter/deepseek/deepseek-v4.1`. The part before the first `/` is the key's provider:
  anthropic, deepseek, google, groq, mistral, openai, opencode, openrouter or xai. The
  agents can read this key, so give it a spending limit.
- **GitHub's machines.** Free in a public repository. In a private one they count
  against your account's minutes. A plan ends after 20 minutes at most, a run after 50.
- **A public repository is public.** Anyone can read the goal, the plan, the logs and
  the files a run hands on.

The project itself learns only how many plans were made and approved in all:
[what Ordewell sends](what-ordewell-sends.md).

## What it can and cannot do to your repository

- Agents run commands without asking, on a machine that is thrown away. They work
  under an account with no GitHub token, which cannot become root, so a test that needs
  `sudo` or Docker does not work there.
- Another job, which runs no code of yours, publishes the result as one commit on a
  new branch. It never touches a branch that exists. It refuses a result that changes
  anything under `.github`, or adds a symbolic link or a submodule.
- You open the pull request yourself, from the link. Your repository's own checks
  then run on code an agent wrote, with whatever secrets they have. Read the change
  first. A service that builds every new branch does so before that.
- The machine has open internet access. A hostile file or dependency in your
  repository could make an agent send your code somewhere. Nothing here prevents that.
