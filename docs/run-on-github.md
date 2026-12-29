# Ordewell in a GitHub issue

Write a goal in an issue of your repository. Ordewell answers with a plan. You
answer `run`, and get a branch and a filled-in pull request. It works in GitHub's
own app on a phone, needs no computer of yours and no AI account, and runs on
GitHub's machines, in your repository.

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
| `run` | Runs the plan shown last, whoever asked for it |
| `stop` | Ends what is running |

`Ordewell:` with its colon has to come first, and `run` or `stop` has to be the whole
comment. Any other comment starts nothing. Editing a comment starts nothing either:
write a new one.

- Ordewell keeps one comment for each plan and turns it from *Making a plan* into
  the plan, the state of the run and its result. It names you when it is your
  turn, which is when GitHub notifies you.
- A goal in a comment brings the issue's own text along if you wrote the issue and
  nobody else changed it. A comment that is no order is not given to the agents, and
  quoted lines are left out.
- After a run that failed, was stopped or met a limit, `run` starts the same plan
  from the beginning. After one that is done, `Ordewell:` starts a new goal, from the
  default branch as it is then.
- Nobody can answer while a run works. The planner answers its agents' questions, tries
  a failed task again or skips one, and the result lists that under *Decided without
  you*. It cannot add a task or change one: only the plan you approved runs. The
  comment links to the live log meanwhile.

## Who can use it

Only a person who may write to the repository at that moment, which is asked of
GitHub for every order. Anyone else's order reaches no agent and gets no answer, but
looking up who wrote it takes a machine about ten seconds. Comments of bots and on pull
requests do not even start that. If strangers flood an issue with orders, yours waits
behind them: lock the issue.

`run` starts exactly the plan that was shown. It is refused when that plan or its
comment changed, when the default branch moved on, or when somebody else had the plan
changed less than a minute before. The result is not published when you edit or delete
your `run` while it works, or when it holds work of a task that is not in the plan
you approved.

## What it costs, and where your code goes

- **Model.** Without a key it uses `opencode/deepseek-v4.1-flash-free`, a free model
  that OpenCode offers for a limited time. The goal and the code the agents read go to
  OpenCode and to the model's provider. By OpenCode's documentation the provider keeps
  nothing and trains on nothing. By OpenCode's terms, OpenCode itself may use what
  an unpaid account sends, and what comes back, to develop and improve its services. The
  free model has a limit that OpenCode does not publish; when it is used up, the comment
  says so, and until when if that is known.
- **Your own key.** Under *Settings > Secrets and variables > Actions*, add a secret
  `ORDEWELL_KEY` and a variable `ORDEWELL_MODEL`, such as
  `openrouter/deepseek/deepseek-v4.1`. The part before the first `/` is the key's provider:
  anthropic, deepseek, google, groq, mistral, openai, opencode, openrouter or xai. The
  agents can read this key, so give it a spending limit. It is taken out of what is
  shown and handed on, but an agent set on giving it away could.
- **GitHub's machines.** Free in a public repository. In a private one they count
  against your account's minutes, each job rounded up to a whole one, so there an order
  by somebody who may only read costs you one too. With no minutes left GitHub starts
  nothing, and nobody answers. A plan ends after 20 minutes at most, a run after 50.
- **A public repository is public.** Anyone can read the goal, the plan, the logs and
  the files a run hands on, which hold what the agents read and wrote. GitHub keeps
  those files for up to 30 days.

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
