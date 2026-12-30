package com.myanflix.bankmonitor;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.graphics.Point;
import android.graphics.Rect;
import android.os.Build;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Xml;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;
import java.io.BufferedReader;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.io.StringWriter;
import org.xmlpull.v1.XmlSerializer;

/**
 * Reads the pages of the phone for Bank Monitor.
 *
 * <p>Android's own "uiautomator dump" starts new for every page, which takes seconds. This does the
 * same reading and gives the same text, but it stays open while Bank Monitor goes through a few
 * pages. It only reads: it presses nothing, types nothing and saves nothing.
 *
 * <p>Bank Monitor writes one line for every page it wants, "[number] page", and gets one line back:
 * "[number] [xml]", "[number] none" while no page is open, or "[number] error [reason]". The program
 * ends when its input ends, and by itself when nobody asks for a page any more.
 */
public final class PageReader {
    private static final long ALONE = 15_000;
    private static volatile long lastRequest = SystemClock.elapsedRealtime();

    private PageReader() {}

    public static void main(String[] arguments) {
        endWhenAlone();
        PrintStream answers = new PrintStream(new FileOutputStream(FileDescriptor.out), false);
        try {
            UiAutomation automation = connect();
            Display display = display();
            answers.print("ready\n");
            answers.flush();
            BufferedReader requests = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
            for (String line = requests.readLine(); line != null; line = requests.readLine()) {
                lastRequest = SystemClock.elapsedRealtime();
                if (!line.endsWith(" page")) continue;
                String answer;
                try {
                    answer = page(automation, display);
                } catch (Exception problem) {
                    answer = "error " + problem;
                }
                String number = line.substring(0, line.indexOf(' '));
                answers.write((number + " " + answer.replace('\n', ' ') + "\n").getBytes("UTF-8"));
                answers.flush();
            }
            // Android's own reader can only be used after this one has let go.
            UiAutomation.class.getDeclaredMethod("disconnect").invoke(automation);
        } catch (Throwable problem) {
            System.err.println(problem);
        }
        Runtime.getRuntime().halt(0);
    }

    // The cable can be pulled out in the middle of a page.
    private static void endWhenAlone() {
        Thread watcher = new Thread(() -> {
            while (SystemClock.elapsedRealtime() - lastRequest < ALONE) SystemClock.sleep(1_000);
            Runtime.getRuntime().halt(1);
        });
        watcher.setDaemon(true);
        watcher.start();
    }

    // As "uiautomator" does it: these parts of Android have no public name.
    private static UiAutomation connect() throws Exception {
        Looper.prepareMainLooper();
        HandlerThread thread = new HandlerThread("PageReader");
        thread.start();
        Object connection = Class.forName("android.app.UiAutomationConnection").getDeclaredConstructor().newInstance();
        UiAutomation automation = UiAutomation.class
            .getDeclaredConstructor(Looper.class, Class.forName("android.app.IUiAutomationConnection"))
            .newInstance(thread.getLooper(), connection);
        UiAutomation.class.getDeclaredMethod("connect").invoke(automation);
        AccessibilityServiceInfo info = automation.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
        automation.setServiceInfo(info);
        return automation;
    }

    private static Display display() throws Exception {
        Class<?> displays = Class.forName("android.hardware.display.DisplayManagerGlobal");
        Object all = displays.getDeclaredMethod("getInstance").invoke(null);
        return (Display) displays.getDeclaredMethod("getRealDisplay", int.class).invoke(all, Display.DEFAULT_DISPLAY);
    }

    private static String page(UiAutomation automation, Display display) throws IOException {
        // Android remembers pages it has read. Always read what is there now.
        if (Build.VERSION.SDK_INT >= 34) automation.clearCache();
        else automation.setServiceInfo(automation.getServiceInfo());
        AccessibilityNodeInfo root = automation.getRootInActiveWindow();
        if (root == null) return "none";
        Point size = new Point();
        display.getRealSize(size);
        StringWriter text = new StringWriter();
        XmlSerializer xml = Xml.newSerializer();
        xml.setOutput(text);
        xml.startDocument("UTF-8", true);
        xml.startTag("", "hierarchy");
        xml.attribute("", "rotation", Integer.toString(display.getRotation()));
        write(xml, root, 0, new Rect(0, 0, size.x, size.y));
        xml.endTag("", "hierarchy");
        xml.endDocument();
        return text.toString();
    }

    private static void write(XmlSerializer xml, AccessibilityNodeInfo node, int index, Rect screen)
            throws IOException {
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        if (!bounds.intersect(screen)) bounds.setEmpty();
        xml.startTag("", "node");
        xml.attribute("", "index", Integer.toString(index));
        xml.attribute("", "text", clean(node.getText()));
        xml.attribute("", "resource-id", clean(node.getViewIdResourceName()));
        xml.attribute("", "class", clean(node.getClassName()));
        xml.attribute("", "package", clean(node.getPackageName()));
        xml.attribute("", "content-desc", clean(node.getContentDescription()));
        xml.attribute("", "checkable", Boolean.toString(node.isCheckable()));
        xml.attribute("", "checked", Boolean.toString(node.isChecked()));
        xml.attribute("", "clickable", Boolean.toString(node.isClickable()));
        xml.attribute("", "enabled", Boolean.toString(node.isEnabled()));
        xml.attribute("", "focusable", Boolean.toString(node.isFocusable()));
        xml.attribute("", "focused", Boolean.toString(node.isFocused()));
        xml.attribute("", "scrollable", Boolean.toString(node.isScrollable()));
        xml.attribute("", "long-clickable", Boolean.toString(node.isLongClickable()));
        xml.attribute("", "password", Boolean.toString(node.isPassword()));
        xml.attribute("", "selected", Boolean.toString(node.isSelected()));
        xml.attribute("", "bounds", bounds.toShortString());
        xml.attribute("", "hint", Build.VERSION.SDK_INT >= 26 ? clean(node.getHintText()) : "");
        for (int position = 0; position < node.getChildCount(); position++) {
            AccessibilityNodeInfo child = node.getChild(position);
            if (child != null && child.isVisibleToUser()) write(xml, child, position, screen);
        }
        xml.endTag("", "node");
    }

    // XML cannot hold every character. "uiautomator" writes a dot for those too.
    private static String clean(CharSequence value) {
        if (value == null) return "";
        StringBuilder result = new StringBuilder(value.length());
        for (int position = 0; position < value.length(); ) {
            int character = Character.codePointAt(value, position);
            position += Character.charCount(character);
            boolean control = character < 0x20 && character != '\t' && character != '\n' && character != '\r';
            boolean unusable = control
                || (character >= 0x7F && character <= 0x9F && character != 0x85)
                || (character >= 0xD800 && character <= 0xDFFF)
                || (character >= 0xFDD0 && character <= 0xFDDF)
                || (character & 0xFFFE) == 0xFFFE;
            if (unusable) result.append('.');
            else result.appendCodePoint(character);
        }
        return result.toString();
    }
}
