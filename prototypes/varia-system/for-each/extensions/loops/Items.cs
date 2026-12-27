using System;
using System.Collections.Generic;
using System.Text.Json;
using Varia.Proof.Contract;

namespace Varia.Loops;

/// <summary>What For each returns for one item, in a graph and in a Function.</summary>
public sealed record Item(string Key, Outcome Outcome, string? Error, object? Result);

/// <summary>One value of the list, with the key that identifies it.</summary>
public sealed record Entry<T>(string Key, T Value);

/// <summary>The rules that both parts share.</summary>
public static class Items
{
    /// <summary>Gives each value its key, or its place from 1 on if there is no key. Throws before anything has started.</summary>
    public static List<Entry<T>> Of<T>(IEnumerable<T> values, Func<T, object?>? key)
    {
        List<Entry<T>> entries = [];
        Dictionary<string, int> places = [];
        foreach (T value in values)
        {
            int place = entries.Count + 1;
            string text = TextOf(key is null ? place : key(value));
            if (text.Length == 0) throw new InvalidOperationException($"Item {place} has no key.");
            if (!places.TryAdd(text, place)) throw new InvalidOperationException($"Items {places[text]} and {place} have the same key \"{text}\".");
            entries.Add(new(text, value));
        }
        return entries;
    }

    public static int AtOnce(int number) => number >= 1 ? number : throw new InvalidOperationException($"At once is {number}, but at least 1 item must run.");

    public static string Failed(int failed, int count) => $"{failed} of {count} items failed.";

    // As in JSON, so that a number or a date gives the same text on every computer.
    private static string TextOf(object? key)
    {
        JsonElement json = JsonSerializer.SerializeToElement(key);
        return json.ValueKind == JsonValueKind.Null ? "" : json.ValueKind == JsonValueKind.String ? json.GetString()! : json.GetRawText();
    }
}

/// <summary>For each in a Function ends with this error if an item failed. A Catch around it can still read the items.</summary>
public sealed class ItemsFailedException(int failed, Item[] items) : Exception(Loops.Items.Failed(failed, items.Length))
{
    public Item[] Items { get; } = items;
}
