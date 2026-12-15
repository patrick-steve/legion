# Legion privacy policy

Last updated: 15 December 2026

Legion is a Jira app that lets machines take Jira work items. It has two parts: the app inside Jira (Atlassian Forge), and Legion Cloud, a service that connects your machines to Jira. This page says what Legion Cloud keeps about your Jira site, why, and for how long.

## What Legion Cloud stores

For each Jira site that installs Legion:

- **Your site's identifier** and the address of its Jira API, so Legion can act on that site only.
- **Machines:** their names, types, the jobs and limits their owners set, and their state (ready, busy, out of service).
- **Runs:** for each job a machine ran, the work item key and title, the machine, the job and its values, when it started and ended, the outcome, a short result summary, and a step-by-step log.
- **People involved in runs:** the Atlassian account IDs of who started, approved, or fixed something (for example, who approved a machine, who assigned a run, who completed a help request), and display names where they appear in a run's log (for example, "Help request PLAT-12 assigned to Priya").
- **Help requests and repair tickets:** the problem a machine reported, the work item key, and who fixed it, so the same problem can go to the same person next time.
- **Bridge credentials:** only a one-way hash of each connected computer's credential, never the credential itself.

Legion Cloud does not store work item descriptions, comments or email addresses. It reads a work item's description only to see whether it names a specific machine. Result files a machine produces pass through Legion Cloud on their way to the work item in Jira; Legion Cloud does not keep them. The server's service logs record events such as "run started" with your site's identifier and work item keys, and are rotated by the operating system.

## Why

Only to run the app: to send each job to the right machine, to write the run record on the work item, to show machine history, and to route a repeated problem to whoever fixed it before. Legion does not sell, share or analyse this data for any other purpose, and it has no advertising or tracking.

## Where and for how long

Legion Cloud runs on a single server in Microsoft Azure (East Asia region), behind HTTPS. Daily backups of its database are kept on the same server for 14 days. Run data is kept while Legion is installed on your site. To have a site's data deleted, open an issue at https://github.com/patrick-steve/legion/issues (without personal details) and say which site; it is deleted within 30 days.

Legion is a Codegeist 2026 hackathon project. If the service is shut down, its data is deleted with it.

## Contact

Questions about this policy: https://github.com/patrick-steve/legion/issues
