# Hazard study

Watch short driving clips and rate how hazardous they feel, using your phone as a slider.

This page explains how to set it up; you can read all of it before you download anything.
**Then read [how to rate the videos](INSTRUCTIONS.md) before you start.**

## Before you start
You need a computer with [Python 3.9 or newer](https://www.python.org/downloads/) and an internet connection, and a phone on
the **same Wi-Fi**. University Wi-Fi often blocks this; use home Wi-Fi or a phone hotspot.
**Turn off any VPN** on the computer and the phone, otherwise the phone cannot find the computer.

## 1. Get it
```
git clone https://github.com/Mi3-Lab/Hazards.git
cd Hazards/hazard-study
```
No git? Press **Code > Download ZIP** on this page, unpack it, and open a terminal in its `hazard-study` folder.

## 2. Run
```
python3 run.py
```
On Windows: `py run.py`. The first start takes a few minutes. The videos load by themselves while you rate. The study opens in your browser; keep the terminal open.
If a firewall asks, choose **Allow**, otherwise your phone cannot connect.

## 3. Rate
1. Press **Open the study screen** and scan the QR code with your phone.
2. First time: **I am new here**, then **choose your own ID** (no password). Next time, continue with that ID.
3. Press **Start**. The slider on the phone goes **up and down, not sideways**. Slide **up** when it feels more hazardous, **down** when it feels safe.
4. Take breaks. **Stop for now** on the phone stops; finished videos are saved. Continue later on the same computer.

## 4. Send your ratings
Press **Save my ratings to send** at the top. A small zip appears in your Downloads folder. Send it to the study team.
Keep this folder until the team confirms that it arrived.

## The phone does not open the page?
1. Turn off any VPN, press Ctrl+C in the terminal, run the program again and scan the **new** QR code.
2. Check that the phone and the computer are on the same Wi-Fi, and not on a guest network.
3. Allow Python in the computer's firewall.
4. Still not? Connect the computer to the phone's hotspot and repeat step 1.

More help is at the end of the [instructions](INSTRUCTIONS.md).
