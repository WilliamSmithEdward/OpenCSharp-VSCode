using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;

namespace SampleApp.Syntax;

/// <summary>Exercises modern C# 8 through C# 14 constructs.</summary>
public static class SyntaxZoo
{
    public record struct Point(int X, int Y);

    public enum Status { Pending = 0, Active = 1, Done = 2 }

    public static string Classify(object? input) => input switch
    {
        null => "empty",
        int n when n > 0 => $"pos:{n}",
        string { Length: > 3 } s => s.ToUpper(),
        [1, 2, .. var rest] => $"list:{rest.Length}",
        _ => "other",
    };

    public static async Task<int> RunAsync()
    {
        int[] nums = [1, 2, 3, 4];
        var raw = """
            Hello raw string
            """;
        var verbatim = @"C:\temp\file.txt";
        var tuple = (Id: 42, Label: raw + verbatim);
        var filtered = from n in nums where n > 1 select n * 2;
        await Task.Delay(1);
        return filtered.Count() + tuple.Id;
    }
}
