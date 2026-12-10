using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using SampleApp.Models;

namespace SampleApp.Services;

/// <summary>Provides greeting and lookup operations for users.</summary>
public class GreeterService
{
    private readonly List<User> _users = [];

    /// <summary>Adds a user to the service.</summary>
    public void Add(User user)
    {
        _users.Add(user);
    }

    /// <summary>Formats a greeting for the given user.</summary>
    /// <param name="user">The user to greet.</param>
    /// <returns>The formatted greeting string.</returns>
    public string FormatGreeting(User user)
    {
        // TODO: support localized greetings
        var message = user.Greet("Welcome");
        return message.Trim();
    }

    /// <summary>Finds all user names asynchronously.</summary>
    public async Task<List<string>> GetNamesAsync()
    {
        await Task.Delay(1);
        return _users.Select(u => u.Name).ToList();
    }
}
