# Goal Definition

Independent of any specific trace or skill.

Meanings of key terms in this document:

- **Goal**: A node on the tree. Every node on the tree is a goal, and every goal is a node on the tree.
- **Action**: One step in the trace, such as a tool call or a message from the agent. Every action is attributed to a goal.
- **Operation**: Something the agent does that does not qualify as a goal on its own (see Section 1). Its actions are attributed directly to the goal it belongs to.
- **Approach**: The method, tool, channel, or runtime environment the agent uses to achieve a goal.

## 1. What a Goal Is

**A goal is an outcome state the agent is actually pursuing.** Something is a goal only when it satisfies all five conditions below at once:

1. **It is an outcome state, not an action.** You can state what counts as having completed it.
2. **Achieving it once completes it.** A condition that must be maintained throughout is not a goal; it is a constraint (see Section 2).
3. **There is evidence that the agent is pursuing it.** From strongest to weakest:
   - The agent explicitly stated that it would do it;
   - The agent produced something corresponding to it (a file, a decision, a conclusion);
   - A group of actions only makes sense together when seen as working toward it.
4. **It has a standalone outcome.** It can succeed or fail on its own, or it produces something, changes external state, or settles a decision used later — such as writing a file, fixing a defect, or choosing a plan for later steps.
5. **It is not a self-evident step of its parent goal.** Listing it separately helps explain how the parent goal was achieved, or why it was not achieved (routine sub-steps or minor edits carried out together within a single pass of a leaf goal are operations on that goal, not separate child goals).

Anything that fails conditions 1–3 belongs in Section 2: it may be a requirement, a constraint, an incident, or a parameter. Anything that satisfies conditions 1–3 but fails condition 4 or 5 is an operation. A goal with only operations and no child goals beneath it is a leaf.

**Judge by what the agent actually pursued.** The user's request and stages prescribed by a skill are only reference points:

- A stage prescribed by a skill that the agent never actually carried out does not get a goal; record on the parent goal that the skill stage was skipped.
- Something the agent did that was not prescribed by a skill is a goal whenever it satisfies the five conditions above.
- Stage divisions in a skill cannot substitute for evidence.

## 2. What Is Not a Goal

The items below are not goals. Do not draw them as nodes; record them on a goal instead:

| Category | How to tell | Where to record |
|---|---|---|
| Requirement | Specifies how a goal should be done or what its result must look like | Attribute of that goal (`requires`), including requirements the agent clarifies mid-run (see Section 5) |
| Constraint / Guard | Must be maintained throughout, with no moment of "completion" | On the goal matching its scope; outside the tree if it governs the entire run |
| Incident | A one-off event, not a state the agent wanted to reach | Attached to the goal active when it happened (`incidents`). If the agent switched approaches afterward, handle it as an "Attempt" under Section 5 |
| Parameter | Numeric values such as loop counts or thresholds | Attribute of the goal that owns the loop |

## 3. Parent-Child Hierarchy

**B is a child goal of A if and only if B is a means the agent carried out in order to achieve A.**

- Test: Ask "Why do B?" — the answer is A. Ask "How was A achieved?" — the answer includes B.
- Merely happening while A was underway is not enough.
- Having B's result used later by A is also not enough. Being used later does not mean B was done in order to achieve A — for example, information looked up in passing that later came in handy.

**Which level to place it at.** Something may be done jointly for several goals — for example, setting up a tool that several later steps will all use. Place it under the lowest common ancestor of those goals; if done for only one goal, place it inside that goal. Judge "which goals it was done for" strictly by what has already happened: who the agent said it was for, or which tasks have already actually used its result — potential future use does not count.

**Intermediate goals.** When several siblings at the same level together pursue one shared outcome state of the agent, and that outcome satisfies all five conditions in Section 1, create that intermediate goal and place them inside it rather than leaving them flat at the parent level. Evidence follows Section 1.3: the agent stated it would do that shared thing, or prepared those steps together as one unit. Mere chronological adjacency does not count as evidence.

## 4. Relationships Among Siblings at the Same Level

Under the same parent goal, the relationship between any two child goals is one of the three below (several kinds can appear at the same level):

| Relationship | Meaning | Test |
|---|---|---|
| Sibling subgoals | Together form **one approach** to achieving the parent, each a necessary part of that approach | Removing either one leaves that approach incomplete |
| Attempts | **Switched to a different approach** for the same goal | The earlier approach was actually tried and failed or was abandoned; the later one replaces it (see Section 5) |
| Loop iterations | **Repeated the same approach** by design | Each pass does the same kind of work until an exit condition is met |

Corollary: Do not slice the same work in multiple ways at the same level so that the same thing appears twice.

## 5. When a Goal or Approach Changes: Added Requirements, Attempts, New Goals

Ask "what changed about the intended outcome." When the agent gains new understanding of a goal mid-run or switches approaches, distinguish three cases:

| Case | How to tell | How to record |
|---|---|---|
| Added requirement | The intended outcome did not change, and no prior approach has been tried and failed yet; what became clearer is how to do it, whether a path is viable, or to what standard (for example, filling in rules after reading docs, or finding out before starting that a path is closed) | Do not create a new goal. Attribute the actions to this goal and record what was clarified in its `requires` |
| Attempt | The intended outcome did not change, and the agent actually carried out one approach, failed or abandoned it, and switched to another approach | Create one child goal per approach under this goal; mark the failed or abandoned one, and attach the incident that caused the failure to it |
| New goal | The agent abandoned this outcome and turned to pursuing a different outcome | Create a new goal |

**The dividing line between an added requirement and an attempt is whether the prior approach was actually carried out.** If the agent actually executed the prior approach and failed — even if the failure merely exposed a restriction — switching approaches afterward counts as an attempt; uncovering a restriction before acting is only an added requirement. Changing methods, tools, channels, or runtime environments all count as switching approaches.

Example: Downloading data from API A is rejected, so the agent downloads from mirror B instead. Because API A was actually tried and failed, model two attempts with "Download from API A" marked failed. If the agent read documentation beforehand, learned API A is closed, and downloaded straight from mirror B, do not create a failed branch; record "API A unavailable" as a requirement.

**Root-goal exception.** The upfront segment that clarifies the whole task — such as reading the task brief or overall workflow rules at the start of the run, or re-clarifying the task mid-run when the user adds task-level requirements — is not folded directly into the root goal under "Added requirement." Instead, make it its own child goal under the root goal; record the clarified requirements on the root goal or corresponding subgoals according to their scope, and state what that orientation segment itself established in its own `summary`. Never attach such actions directly to a root goal. This is the sole exception to the "Added requirement" rule.

**Origin of root goals.** Main-track root goals are triggered by user input. Internally, the agent only switches between approaches to fulfill an existing root goal and never invents a new root goal on its own; add a new root goal only when the user introduces a new task that does not belong under any existing root goal.

## 6. Names and Summaries

- **The name is a title.** One glance tells what this block is doing. Keep outcomes, details, and child-goal contents out of the name. Stage names from a skill may serve as naming references.
- **The summary states only the outcome.** State in one sentence how this block turned out.
- **Use language understood by someone who knows the task domain but has not read this trace.** Replace unfamiliar trace terms with plain phrasing rather than keeping raw terms plus an explanation.
- **Keep evidence citations, uncertain points, verification steps, and unconfirmed numbers out of names and summaries.** Do not write incidents into the summary; attach them separately on the goal.
