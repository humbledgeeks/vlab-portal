# vLab Portal user guide

The portal gives you your own lab: a set of virtual machines on a private network that nobody else uses. Nothing you do in your lab affects other people's labs.

## Sign in

Open the portal's address and sign in with the username and one-time password your administrator gave you. You choose a new password (at least 10 characters) the first time. After 5 wrong passwords you have to wait 15 minutes.

## Get a lab

There are two ways, depending on what your administrator has given you:

| | **Catalog** | **Blueprints** |
|---|---|---|
| What you get | a copy of a ready-made lab | a new lab, installed from scratch |
| Button | **Provision** | **Build** |
| Ready in | about a minute | about an hour or more. Builds run one at a time, so yours may have to wait |
| Snapshots | yes | no |

If you don't see **Blueprints** in the menu, you haven't been given access to build labs.

You can close the page while a lab is being made. **Activity** shows how far it is.

## Use your lab

Your labs are under **My labs**.

* **Start** turns the lab on.
* **Connect** opens the lab's Windows desktop in a new browser tab. It works once the lab is running, which can take a few minutes after **Start**.
* **Shut down** turns the lab off cleanly. **Power off** is like pulling the plug.
* Click the lab's **name** to see its machines, diagram and history.

Shut your lab down when you aren't using it, so that others have room.

## Snapshots

For a lab from the catalog, click its name and use **Take snapshot** before you try something risky. **Restore** takes the lab back to that point, and **Reset to original** to how you first got it. Everything after that point is lost, including later snapshots. The lab is off afterwards; use **Start**.

## Your lab lasts 30 days

| When | What happens |
|---|---|
| Any time before it is deleted | you can ask for more time |
| Day 30 | the lab is powered off and can't be started |
| Day 37 | the lab is **deleted and can't be recovered** |

The expiry date is shown with your lab. The portal doesn't send reminders, so keep an eye on it.

**To keep a lab longer**, click its name, choose **Request more time** and say why. An administrator decides. Your lab isn't deleted while your request is waiting. If it is declined, the dates above apply again.

Copy anything you want to keep out of the lab in time.

## How many labs you can have

You have a limit, normally 5, for copies and builds together. At the limit, remove a lab first: **Destroy** deletes it for good, and asks you to type its name to confirm.

## If something goes wrong

| Problem | What to do |
|---|---|
| **Connect** is greyed out | start the lab and wait a few minutes |
| **Connect** opens but shows no desktop | Windows may still be starting. Close the tab and try again in a few minutes |
| "Not enough memory for this lab" | the system is full at the moment. Shut down labs you don't need, or try later |
| "This lab can't be built right now" | ask your administrator |
| The build failed | tell your administrator the lab's name. The failed lab counts towards your limit until you destroy it |
| You forgot your password | ask your administrator for a new one |
