# wsfs-aitutor

> **_Workspace (`ws`) filesystem (`fs`) with an embedded AI tutor (`aitutor`)_**

> I.e., somewhere students can do their work (meaning pre-configured files with built-in editors for rendering structured data and general purpose computing tools like browser-side python execution), with their work saved and versioned in a distributed-like file system, and their whole system is visible to an AI tutor

## ...

- Users
  - Identified by email (should be hashed, so DB only stores hashed IDs)
  - Email authentication happens via a third party OIDC provider (currently MIT touchstone, github, Microsoft)
    - Need to add a way for coding agents to 'login' to a deployed version of the app, perhaps using an API secret key kind of setup

- Courses 
- Course Events
- Workspaces
  - One per student per course event
  - Can be shared collaboratively (i.e. collaborative file editing, and 

- 
